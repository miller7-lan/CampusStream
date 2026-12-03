// Node owns each bound descriptor once its net.Socket/dgram.Socket adopts it.
#include <node_api.h>
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <net/if.h>
#include <netinet/in.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <sys/socket.h>
#include <unistd.h>

static napi_value fail(napi_env env, const char *operation) {
    char message[256];
    snprintf(message, sizeof(message), "%s: %s", operation, strerror(errno));
    napi_throw_error(env, "ERR_DARWIN_SOCKET", message);
    return NULL;
}

static bool args(napi_env env, napi_callback_info info, size_t count, napi_value *values) {
    size_t n = count;
    if (napi_get_cb_info(env, info, &n, values, NULL, NULL) == napi_ok && n == count)
        return true;
    napi_throw_type_error(env, NULL, "Invalid socket arguments");
    return false;
}

static bool uint_arg(napi_env env, napi_value value, uint32_t max, uint32_t *out) {
    double n;
    if (napi_get_value_double(env, value, &n) == napi_ok &&
        n >= 0 && n <= max && (uint32_t)n == n) {
        *out = (uint32_t)n;
        return true;
    }
    napi_throw_range_error(env, NULL, "Invalid unsigned integer");
    return false;
}

static bool string_arg(napi_env env, napi_value value, char *out, size_t capacity) {
    size_t length;
    if (napi_get_value_string_utf8(env, value, NULL, 0, &length) == napi_ok &&
        length < capacity &&
        napi_get_value_string_utf8(env, value, out, capacity, &length) == napi_ok &&
        strlen(out) == length)
        return true;
    napi_throw_type_error(env, NULL, "Invalid IP address or interface name");
    return false;
}

static bool endpoint(napi_env env, napi_value ip, uint32_t port, struct sockaddr_in *addr) {
    char text[INET_ADDRSTRLEN];
    if (!string_arg(env, ip, text, sizeof(text))) return false;
    *addr = (struct sockaddr_in){.sin_family = AF_INET, .sin_port = htons(port)};
    if (inet_pton(AF_INET, text, &addr->sin_addr) == 1) return true;
    napi_throw_type_error(env, NULL, "Expected an IPv4 address");
    return false;
}

static napi_value number(napi_env env, uint32_t n) {
    napi_value value;
    napi_create_uint32(env, n, &value);
    return value;
}

static int read_index(int fd, uint32_t *index) {
    socklen_t length = sizeof(*index);
    if (getsockopt(fd, IPPROTO_IP, IP_BOUND_IF, index, &length) < 0) return -1;
    if (length != sizeof(*index)) {
        errno = EINVAL;
        return -1;
    }
    return 0;
}

static int pin(int fd, uint32_t index) {
    if (!index) {
        errno = EINVAL;
        return -1;
    }
    uint32_t verified;
    if (setsockopt(fd, IPPROTO_IP, IP_BOUND_IF, &index, sizeof(index)) < 0 ||
        read_index(fd, &verified) < 0)
        return -1;
    if (index != verified) {
        errno = ENXIO;
        return -1;
    }
    return 0;
}

static napi_value pin_fd(napi_env env, napi_callback_info info) {
    napi_value a[2];
    uint32_t fd, index;
    if (!args(env, info, 2, a) || !uint_arg(env, a[0], INT_MAX, &fd) ||
        !uint_arg(env, a[1], UINT32_MAX, &index)) return NULL;
    if (pin(fd, index) < 0) return fail(env, "IP_BOUND_IF");
    return number(env, index);
}

static napi_value bound_index(napi_env env, napi_callback_info info) {
    napi_value a[1];
    uint32_t fd, index;
    if (!args(env, info, 1, a) || !uint_arg(env, a[0], INT_MAX, &fd)) return NULL;
    if (read_index(fd, &index) < 0) return fail(env, "getsockopt(IP_BOUND_IF)");
    return number(env, index);
}

static napi_value open_bound(napi_env env, napi_callback_info info) {
    napi_value a[5];
    uint32_t port, index;
    bool udp, reuse;
    struct sockaddr_in local;
    if (!args(env, info, 5, a) || !uint_arg(env, a[0], UINT32_MAX, &index) ||
        !uint_arg(env, a[2], UINT16_MAX, &port) || !endpoint(env, a[1], port, &local))
        return NULL;
    if (napi_get_value_bool(env, a[3], &udp) != napi_ok ||
        napi_get_value_bool(env, a[4], &reuse) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected UDP and reuse booleans");
        return NULL;
    }
    int fd = socket(AF_INET, udp ? SOCK_DGRAM : SOCK_STREAM, 0);
    if (fd < 0) return fail(env, "socket");
    int one = 1;
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 || pin(fd, index) < 0 ||
        (reuse && setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one)) < 0) ||
        bind(fd, (struct sockaddr *)&local, sizeof(local)) < 0) {
        napi_value error = fail(env, "bind pinned IPv4 socket");
        close(fd);
        return error;
    }
    if (udp) {
        int bufsize = 2 * 1024 * 1024;
        (void)setsockopt(fd, SOL_SOCKET, SO_SNDBUF, &bufsize, sizeof(bufsize));
        (void)setsockopt(fd, SOL_SOCKET, SO_RCVBUF, &bufsize, sizeof(bufsize));
    }
    return number(env, fd);
}

static napi_value send_udp(napi_env env, napi_callback_info info) {
    napi_value a[4];
    uint32_t fd, port;
    struct sockaddr_in peer;
    void *data;
    size_t size;
    if (!args(env, info, 4, a) || !uint_arg(env, a[0], INT_MAX, &fd) ||
        !uint_arg(env, a[2], UINT16_MAX, &port) || !endpoint(env, a[3], port, &peer))
        return NULL;
    if (napi_get_buffer_info(env, a[1], &data, &size) != napi_ok) {
        napi_throw_type_error(env, NULL, "Expected a datagram buffer");
        return NULL;
    }
    ssize_t sent;
    do {
        sent = sendto(fd, data, size, 0, (struct sockaddr *)&peer, sizeof(peer));
    } while (sent < 0 && errno == EINTR);
    if (sent < 0) return fail(env, "sendto");
    return number(env, (uint32_t)sent);
}

static napi_value interface_index(napi_env env, napi_callback_info info) {
    napi_value a[1];
    char name[IF_NAMESIZE];
    if (!args(env, info, 1, a) || !string_arg(env, a[0], name, sizeof(name))) return NULL;
    return number(env, if_nametoindex(name));
}

static napi_value interface_name(napi_env env, napi_callback_info info) {
    napi_value a[1], result;
    uint32_t index;
    char name[IF_NAMESIZE];
    if (!args(env, info, 1, a) || !uint_arg(env, a[0], UINT32_MAX, &index)) return NULL;
    if (!index || !if_indextoname(index, name)) {
        napi_create_string_utf8(env, "", 0, &result);
        return result;
    }
    napi_create_string_utf8(env, name, NAPI_AUTO_LENGTH, &result);
    return result;
}

static napi_value route_source(napi_env env, napi_callback_info info) {
    napi_value a[2], result;
    uint32_t index;
    struct sockaddr_in peer, local;
    socklen_t size = sizeof(local);
    if (!args(env, info, 2, a) || !uint_arg(env, a[0], UINT32_MAX, &index) ||
        !endpoint(env, a[1], 9, &peer)) return NULL;
    // UDP connect performs a kernel route lookup without sending a packet.
    int fd = socket(AF_INET, SOCK_DGRAM, 0);
    if (fd < 0) return fail(env, "socket");
    char ip[INET_ADDRSTRLEN];
    if (fcntl(fd, F_SETFD, FD_CLOEXEC) < 0 ||
        (index && pin(fd, index) < 0) || connect(fd, (struct sockaddr *)&peer, sizeof(peer)) < 0 ||
        getsockname(fd, (struct sockaddr *)&local, &size) < 0 ||
        !inet_ntop(AF_INET, &local.sin_addr, ip, sizeof(ip))) {
        napi_value error = fail(env, "IPv4 route source");
        close(fd);
        return error;
    }
    close(fd);
    napi_create_string_utf8(env, ip, NAPI_AUTO_LENGTH, &result);
    return result;
}

NAPI_MODULE_INIT() {
    const napi_property_descriptor methods[] = {
        {.utf8name = "pin", .method = pin_fd},
        {.utf8name = "boundIndex", .method = bound_index},
        {.utf8name = "openBound", .method = open_bound},
        {.utf8name = "sendUdp", .method = send_udp},
        {.utf8name = "interfaceIndex", .method = interface_index},
        {.utf8name = "interfaceName", .method = interface_name},
        {.utf8name = "routeSource", .method = route_source},
    };
    napi_define_properties(env, exports, sizeof(methods) / sizeof(methods[0]), methods);
    return exports;
}
