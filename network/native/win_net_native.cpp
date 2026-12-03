// Self-contained MinGW64 C++ N-API native addon for CampusStream M1
// Provides fast Windows adapter enumeration (GetAdaptersAddresses + GetIfEntry2),
// GetBestRoute2 route queries, Winsock IP_UNICAST_IF (31) socket pinning,
// pinned UDP/TCP sockets with threadsafe JS callbacks, and INetFwPolicy2 diagnostics.
// Zero external node_api.h / node-gyp dependency: resolves napi_* from node.exe.

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif

#include <winsock2.h>
#include <ws2tcpip.h>
#include <ws2ipdef.h>
#include <iphlpapi.h>
#include <netioapi.h>
#include <windows.h>
#include <objbase.h>
#include <oleauto.h>
#include <netfw.h>

#include <atomic>
#include <cctype>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <cstring>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#ifndef IP_UNICAST_IF
#define IP_UNICAST_IF 31
#endif

// ---------------------------------------------------------------------------
// Minimal N-API ABI declarations (resolved dynamically from node.exe)
// ---------------------------------------------------------------------------
extern "C" {
typedef struct napi_env__* napi_env;
typedef struct napi_value__* napi_value;
typedef struct napi_ref__* napi_ref;
typedef struct napi_handle_scope__* napi_handle_scope;
typedef struct napi_callback_info__* napi_callback_info;
typedef struct napi_deferred__* napi_deferred;
typedef struct napi_async_work__* napi_async_work;
typedef struct napi_threadsafe_function__* napi_threadsafe_function;

typedef enum {
  napi_ok = 0,
  napi_invalid_arg,
  napi_object_expected,
  napi_string_expected,
  napi_name_expected,
  napi_function_expected,
  napi_number_expected,
  napi_boolean_expected,
  napi_array_expected,
  napi_generic_failure,
  napi_pending_exception,
  napi_cancelled,
  napi_escape_called_twice,
  napi_handle_scope_mismatch,
  napi_callback_scope_mismatch,
  napi_queue_full,
  napi_closing,
  napi_bigint_expected,
  napi_date_expected,
  napi_arraybuffer_expected,
  napi_detachable_arraybuffer_expected,
  napi_would_deadlock
} napi_status;

typedef enum {
  napi_undefined = 0,
  napi_null,
  napi_boolean,
  napi_number,
  napi_string,
  napi_symbol,
  napi_object,
  napi_function,
  napi_external,
  napi_bigint
} napi_valuetype;

typedef enum {
  napi_default = 0,
  napi_writable = 1 << 0,
  napi_enumerable = 1 << 1,
  napi_configurable = 1 << 2,
  napi_static = 1 << 10
} napi_property_attributes;

typedef enum {
  napi_tsfn_nonblocking = 0,
  napi_tsfn_blocking = 1
} napi_threadsafe_function_call_mode;

typedef enum {
  napi_tsfn_release = 0,
  napi_tsfn_abort = 1
} napi_threadsafe_function_release_mode;

typedef napi_value (*napi_callback)(napi_env env, napi_callback_info info);
typedef void (*napi_finalize)(napi_env env, void* finalize_data, void* finalize_hint);
typedef void (*napi_cleanup_hook)(void* arg);
typedef void (*napi_async_execute_callback)(napi_env env, void* data);
typedef void (*napi_async_complete_callback)(napi_env env, napi_status status, void* data);
typedef void (*napi_threadsafe_function_call_js)(napi_env env, napi_value js_callback, void* context, void* data);

typedef struct {
  const char* utf8name;
  napi_value name;
  napi_callback method;
  napi_callback getter;
  napi_callback setter;
  napi_value value;
  napi_property_attributes attributes;
  void* data;
} napi_property_descriptor;

static constexpr size_t NAPI_AUTO_LENGTH = (size_t)-1;
}

namespace {

struct NapiTable {
  napi_status (*get_cb_info)(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
  napi_status (*typeof_val)(napi_env, napi_value, napi_valuetype*);
  napi_status (*get_undefined)(napi_env, napi_value*);
  napi_status (*get_null)(napi_env, napi_value*);
  napi_status (*get_boolean)(napi_env, bool, napi_value*);
  napi_status (*create_int32)(napi_env, int32_t, napi_value*);
  napi_status (*create_uint32)(napi_env, uint32_t, napi_value*);
  napi_status (*create_int64)(napi_env, int64_t, napi_value*);
  napi_status (*create_double)(napi_env, double, napi_value*);
  napi_status (*create_string_utf8)(napi_env, const char*, size_t, napi_value*);
  napi_status (*create_object)(napi_env, napi_value*);
  napi_status (*create_array)(napi_env, napi_value*);
  napi_status (*create_array_with_length)(napi_env, size_t, napi_value*);
  napi_status (*create_function)(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
  napi_status (*create_external)(napi_env, void*, napi_finalize, void*, napi_value*);
  napi_status (*get_value_external)(napi_env, napi_value, void**);
  napi_status (*create_buffer_copy)(napi_env, size_t, const void*, void**, napi_value*);
  napi_status (*get_buffer_info)(napi_env, napi_value, void**, size_t*);
  napi_status (*is_buffer)(napi_env, napi_value, bool*);
  napi_status (*is_array)(napi_env, napi_value, bool*);
  napi_status (*get_array_length)(napi_env, napi_value, uint32_t*);
  napi_status (*get_element)(napi_env, napi_value, uint32_t, napi_value*);
  napi_status (*set_element)(napi_env, napi_value, uint32_t, napi_value);
  napi_status (*set_named_property)(napi_env, napi_value, const char*, napi_value);
  napi_status (*get_named_property)(napi_env, napi_value, const char*, napi_value*);
  napi_status (*has_named_property)(napi_env, napi_value, const char*, bool*);
  napi_status (*get_value_int32)(napi_env, napi_value, int32_t*);
  napi_status (*get_value_uint32)(napi_env, napi_value, uint32_t*);
  napi_status (*get_value_int64)(napi_env, napi_value, int64_t*);
  napi_status (*get_value_double)(napi_env, napi_value, double*);
  napi_status (*get_value_bool)(napi_env, napi_value, bool*);
  napi_status (*get_value_string_utf8)(napi_env, napi_value, char*, size_t, size_t*);
  napi_status (*get_value_bigint_uint64)(napi_env, napi_value, uint64_t*, bool*);
  napi_status (*create_bigint_uint64)(napi_env, uint64_t, napi_value*);
  napi_status (*throw_error)(napi_env, const char*, const char*);
  napi_status (*create_error)(napi_env, napi_value, napi_value, napi_value*);
  napi_status (*create_promise)(napi_env, napi_deferred*, napi_value*);
  napi_status (*resolve_deferred)(napi_env, napi_deferred, napi_value);
  napi_status (*reject_deferred)(napi_env, napi_deferred, napi_value);
  napi_status (*create_async_work)(napi_env, napi_value, napi_value, napi_async_execute_callback, napi_async_complete_callback, void*, napi_async_work*);
  napi_status (*delete_async_work)(napi_env, napi_async_work);
  napi_status (*queue_async_work)(napi_env, napi_async_work);
  napi_status (*create_threadsafe_function)(napi_env, napi_value, napi_value, napi_value, size_t, size_t, void*, napi_finalize, void*, napi_threadsafe_function_call_js, napi_threadsafe_function*);
  napi_status (*call_threadsafe_function)(napi_threadsafe_function, void*, napi_threadsafe_function_call_mode);
  napi_status (*release_threadsafe_function)(napi_threadsafe_function, napi_threadsafe_function_release_mode);
  napi_status (*unref_threadsafe_function)(napi_env, napi_threadsafe_function);
  napi_status (*ref_threadsafe_function)(napi_env, napi_threadsafe_function);
  napi_status (*add_env_cleanup_hook)(napi_env, napi_cleanup_hook, void*);
  napi_status (*remove_env_cleanup_hook)(napi_env, napi_cleanup_hook, void*);
  napi_status (*get_global)(napi_env, napi_value*);
  napi_status (*call_function)(napi_env, napi_value, napi_value, size_t, const napi_value*, napi_value*);
  napi_status (*define_properties)(napi_env, napi_value, size_t, const napi_property_descriptor*);
};

NapiTable g_napi{};
std::once_flag g_initOnce;

template <typename T>
bool LoadSym(HMODULE mod, const char* name, T& out) {
  FARPROC p = GetProcAddress(mod, name);
  if (!p) return false;
  out = reinterpret_cast<T>(p);
  return true;
}

bool InitNapiTable() {
  HMODULE mod = GetModuleHandleA(nullptr);
  if (!mod) return false;
  bool ok = true;
  ok &= LoadSym(mod, "napi_get_cb_info", g_napi.get_cb_info);
  ok &= LoadSym(mod, "napi_typeof", g_napi.typeof_val);
  ok &= LoadSym(mod, "napi_get_undefined", g_napi.get_undefined);
  ok &= LoadSym(mod, "napi_get_null", g_napi.get_null);
  ok &= LoadSym(mod, "napi_get_boolean", g_napi.get_boolean);
  ok &= LoadSym(mod, "napi_create_int32", g_napi.create_int32);
  ok &= LoadSym(mod, "napi_create_uint32", g_napi.create_uint32);
  ok &= LoadSym(mod, "napi_create_int64", g_napi.create_int64);
  ok &= LoadSym(mod, "napi_create_double", g_napi.create_double);
  ok &= LoadSym(mod, "napi_create_string_utf8", g_napi.create_string_utf8);
  ok &= LoadSym(mod, "napi_create_object", g_napi.create_object);
  ok &= LoadSym(mod, "napi_create_array", g_napi.create_array);
  ok &= LoadSym(mod, "napi_create_array_with_length", g_napi.create_array_with_length);
  ok &= LoadSym(mod, "napi_create_function", g_napi.create_function);
  ok &= LoadSym(mod, "napi_create_external", g_napi.create_external);
  ok &= LoadSym(mod, "napi_get_value_external", g_napi.get_value_external);
  ok &= LoadSym(mod, "napi_create_buffer_copy", g_napi.create_buffer_copy);
  ok &= LoadSym(mod, "napi_get_buffer_info", g_napi.get_buffer_info);
  ok &= LoadSym(mod, "napi_is_buffer", g_napi.is_buffer);
  ok &= LoadSym(mod, "napi_is_array", g_napi.is_array);
  ok &= LoadSym(mod, "napi_get_array_length", g_napi.get_array_length);
  ok &= LoadSym(mod, "napi_get_element", g_napi.get_element);
  ok &= LoadSym(mod, "napi_set_element", g_napi.set_element);
  ok &= LoadSym(mod, "napi_set_named_property", g_napi.set_named_property);
  ok &= LoadSym(mod, "napi_get_named_property", g_napi.get_named_property);
  ok &= LoadSym(mod, "napi_has_named_property", g_napi.has_named_property);
  ok &= LoadSym(mod, "napi_get_value_int32", g_napi.get_value_int32);
  ok &= LoadSym(mod, "napi_get_value_uint32", g_napi.get_value_uint32);
  ok &= LoadSym(mod, "napi_get_value_int64", g_napi.get_value_int64);
  ok &= LoadSym(mod, "napi_get_value_double", g_napi.get_value_double);
  ok &= LoadSym(mod, "napi_get_value_bool", g_napi.get_value_bool);
  ok &= LoadSym(mod, "napi_get_value_string_utf8", g_napi.get_value_string_utf8);
  ok &= LoadSym(mod, "napi_get_value_bigint_uint64", g_napi.get_value_bigint_uint64);
  ok &= LoadSym(mod, "napi_create_bigint_uint64", g_napi.create_bigint_uint64);
  ok &= LoadSym(mod, "napi_throw_error", g_napi.throw_error);
  ok &= LoadSym(mod, "napi_create_error", g_napi.create_error);
  ok &= LoadSym(mod, "napi_create_promise", g_napi.create_promise);
  ok &= LoadSym(mod, "napi_resolve_deferred", g_napi.resolve_deferred);
  ok &= LoadSym(mod, "napi_reject_deferred", g_napi.reject_deferred);
  ok &= LoadSym(mod, "napi_create_async_work", g_napi.create_async_work);
  ok &= LoadSym(mod, "napi_delete_async_work", g_napi.delete_async_work);
  ok &= LoadSym(mod, "napi_queue_async_work", g_napi.queue_async_work);
  ok &= LoadSym(mod, "napi_create_threadsafe_function", g_napi.create_threadsafe_function);
  ok &= LoadSym(mod, "napi_call_threadsafe_function", g_napi.call_threadsafe_function);
  ok &= LoadSym(mod, "napi_release_threadsafe_function", g_napi.release_threadsafe_function);
  LoadSym(mod, "napi_unref_threadsafe_function", g_napi.unref_threadsafe_function);
  LoadSym(mod, "napi_ref_threadsafe_function", g_napi.ref_threadsafe_function);
  ok &= LoadSym(mod, "napi_add_env_cleanup_hook", g_napi.add_env_cleanup_hook);
  ok &= LoadSym(mod, "napi_remove_env_cleanup_hook", g_napi.remove_env_cleanup_hook);
  ok &= LoadSym(mod, "napi_get_global", g_napi.get_global);
  ok &= LoadSym(mod, "napi_call_function", g_napi.call_function);
  ok &= LoadSym(mod, "napi_define_properties", g_napi.define_properties);
  return ok;
}

void EnsureWinsock() {
  std::call_once(g_initOnce, []() {
    WSADATA wsa{};
    WSAStartup(MAKEWORD(2, 2), &wsa);
  });
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
std::string WideToUtf8(const wchar_t* wstr) {
  if (!wstr || !*wstr) return {};
  int len = WideCharToMultiByte(CP_UTF8, 0, wstr, -1, nullptr, 0, nullptr, nullptr);
  if (len <= 1) return {};
  std::string out(static_cast<size_t>(len - 1), '\0');
  WideCharToMultiByte(CP_UTF8, 0, wstr, -1, out.data(), len, nullptr, nullptr);
  return out;
}

std::string SockAddrToIpString(const sockaddr* sa) {
  if (!sa) return {};
  char buf[INET6_ADDRSTRLEN] = {};
  if (sa->sa_family == AF_INET) {
    const auto* sin = reinterpret_cast<const sockaddr_in*>(sa);
    if (inet_ntop(AF_INET, &sin->sin_addr, buf, sizeof(buf))) {
      return std::string(buf);
    }
  } else if (sa->sa_family == AF_INET6) {
    const auto* sin6 = reinterpret_cast<const sockaddr_in6*>(sa);
    if (inet_ntop(AF_INET6, &sin6->sin6_addr, buf, sizeof(buf))) {
      return std::string(buf);
    }
  }
  return {};
}

napi_value MakeStr(napi_env env, const std::string& s) {
  napi_value v{};
  g_napi.create_string_utf8(env, s.data(), s.size(), &v);
  return v;
}

napi_value MakeBool(napi_env env, bool b) {
  napi_value v{};
  g_napi.get_boolean(env, b, &v);
  return v;
}

napi_value MakeInt32(napi_env env, int32_t n) {
  napi_value v{};
  g_napi.create_int32(env, n, &v);
  return v;
}

napi_value MakeUint32(napi_env env, uint32_t n) {
  napi_value v{};
  g_napi.create_uint32(env, n, &v);
  return v;
}

napi_value MakeDouble(napi_env env, double d) {
  napi_value v{};
  g_napi.create_double(env, d, &v);
  return v;
}

void SetProp(napi_env env, napi_value obj, const char* key, napi_value val) {
  g_napi.set_named_property(env, obj, key, val);
}

bool GetStrVal(napi_env env, napi_value val, std::string& out) {
  napi_valuetype t{};
  if (g_napi.typeof_val(env, val, &t) != napi_ok || t != napi_string) return false;
  size_t needed = 0;
  if (g_napi.get_value_string_utf8(env, val, nullptr, 0, &needed) != napi_ok) return false;
  out.assign(needed, '\0');
  size_t copied = 0;
  if (g_napi.get_value_string_utf8(env, val, out.data(), needed + 1, &copied) != napi_ok) return false;
  out.resize(copied);
  return true;
}

bool GetStrictUint32Val(napi_env env, napi_value val, uint32_t& out) {
  napi_valuetype t{};
  if (g_napi.typeof_val(env, val, &t) != napi_ok || t != napi_number) return false;
  double d = 0.0;
  if (g_napi.get_value_double(env, val, &d) != napi_ok) return false;
  if (!std::isfinite(d) || d < 0.0 || d > 4294967295.0) return false;
  uint32_t u = static_cast<uint32_t>(d);
  if (static_cast<double>(u) != d) return false;
  out = u;
  return true;
}

bool GetNamedUint32(napi_env env, napi_value obj, const char* key, uint32_t& out) {
  bool has = false;
  if (g_napi.has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
  napi_value prop{};
  if (g_napi.get_named_property(env, obj, key, &prop) != napi_ok) return false;
  return GetStrictUint32Val(env, prop, out);
}

bool GetNamedBool(napi_env env, napi_value obj, const char* key, bool& out) {
  bool has = false;
  if (g_napi.has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
  napi_value prop{};
  if (g_napi.get_named_property(env, obj, key, &prop) != napi_ok) return false;
  napi_valuetype t{};
  if (g_napi.typeof_val(env, prop, &t) != napi_ok || t != napi_boolean) return false;
  return g_napi.get_value_bool(env, prop, &out) == napi_ok;
}

bool GetNamedString(napi_env env, napi_value obj, const char* key, std::string& out) {
  bool has = false;
  if (g_napi.has_named_property(env, obj, key, &has) != napi_ok || !has) return false;
  napi_value prop{};
  if (g_napi.get_named_property(env, obj, key, &prop) != napi_ok) return false;
  return GetStrVal(env, prop, out);
}

napi_value MakeError(napi_env env, const char* code, const std::string& msg) {
  napi_value codeVal = MakeStr(env, code ? code : "ERR_NATIVE");
  napi_value msgVal = MakeStr(env, msg);
  napi_value err{};
  g_napi.create_error(env, codeVal, msgVal, &err);
  return err;
}

std::string FormatWsaError(const char* prefix, int err) {
  char buf[256];
  std::snprintf(buf, sizeof(buf), "%s (WSA error %d)", prefix, err);
  return std::string(buf);
}

// ---------------------------------------------------------------------------
// 1. enumerateAdapters()
// ---------------------------------------------------------------------------
napi_value EnumerateAdapters(napi_env env, napi_callback_info /*info*/) {
  EnsureWinsock();

  ULONG bufLen = 32768;
  std::vector<uint8_t> buf(bufLen);
  ULONG flags = GAA_FLAG_INCLUDE_PREFIX | GAA_FLAG_INCLUDE_GATEWAYS;
  ULONG ret = GetAdaptersAddresses(AF_INET, flags, nullptr,
                                   reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()), &bufLen);
  if (ret == ERROR_BUFFER_OVERFLOW) {
    buf.resize(bufLen);
    ret = GetAdaptersAddresses(AF_INET, flags, nullptr,
                               reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()), &bufLen);
  }
  if (ret != NO_ERROR) {
    g_napi.throw_error(env, "ERR_IPHLPAPI", FormatWsaError("GetAdaptersAddresses failed", static_cast<int>(ret)).c_str());
    return nullptr;
  }

  PMIB_IPFORWARD_TABLE2 fwdTable = nullptr;
  GetIpForwardTable2(AF_INET, &fwdTable);
  PMIB_UNICASTIPADDRESS_TABLE uniTable = nullptr;
  GetUnicastIpAddressTable(AF_INET, &uniTable);

  napi_value arr{};
  g_napi.create_array(env, &arr);
  uint32_t arrIdx = 0;

  for (auto* aa = reinterpret_cast<PIP_ADAPTER_ADDRESSES>(buf.data()); aa != nullptr; aa = aa->Next) {
    MIB_IF_ROW2 ifRow{};
    ifRow.InterfaceIndex = aa->IfIndex;
    bool hasRow = (GetIfEntry2(&ifRow) == NO_ERROR);

    bool hwIface = hasRow && (ifRow.InterfaceAndOperStatusFlags.HardwareInterface != 0);
    bool connPresent = hasRow && (ifRow.InterfaceAndOperStatusFlags.ConnectorPresent != 0);
    bool endPointIface = hasRow && (ifRow.InterfaceAndOperStatusFlags.EndPointInterface != 0);
    uint32_t mediaType = hasRow ? static_cast<uint32_t>(ifRow.MediaType) : 0;
    uint32_t physMedia = hasRow ? static_cast<uint32_t>(ifRow.PhysicalMediumType) : 0;
    double txBps = 0.0;
    double rxBps = 0.0;
    if (hasRow) {
      if (ifRow.TransmitLinkSpeed != ~0ULL) txBps = static_cast<double>(ifRow.TransmitLinkSpeed);
      if (ifRow.ReceiveLinkSpeed != ~0ULL) rxBps = static_cast<double>(ifRow.ReceiveLinkSpeed);
    } else {
      if (aa->TransmitLinkSpeed != ~0ULL) txBps = static_cast<double>(aa->TransmitLinkSpeed);
      if (aa->ReceiveLinkSpeed != ~0ULL) rxBps = static_cast<double>(aa->ReceiveLinkSpeed);
    }

    bool hasDefaultRoute = false;
    uint32_t defaultRouteMetric = 0;
    if (fwdTable) {
      for (ULONG i = 0; i < fwdTable->NumEntries; ++i) {
        const MIB_IPFORWARD_ROW2& r = fwdTable->Table[i];
        if (r.InterfaceIndex == aa->IfIndex &&
            r.DestinationPrefix.PrefixLength == 0 &&
            r.DestinationPrefix.Prefix.si_family == AF_INET) {
          uint32_t effMetric = r.Metric + aa->Ipv4Metric;
          if (!hasDefaultRoute || effMetric < defaultRouteMetric) {
            hasDefaultRoute = true;
            defaultRouteMetric = effMetric;
          }
        }
      }
    }

    napi_value uaddrs{};
    g_napi.create_array(env, &uaddrs);
    uint32_t uIdx = 0;
    for (auto* ua = aa->FirstUnicastAddress; ua != nullptr; ua = ua->Next) {
      if (!ua->Address.lpSockaddr || ua->Address.lpSockaddr->sa_family != AF_INET) continue;
      std::string ipStr = SockAddrToIpString(ua->Address.lpSockaddr);
      if (ipStr.empty()) continue;
      bool skipAsSource = false;
      if (uniTable) {
        const auto* uSin = reinterpret_cast<const sockaddr_in*>(ua->Address.lpSockaddr);
        for (ULONG ui = 0; ui < uniTable->NumEntries; ++ui) {
          const auto& ur = uniTable->Table[ui];
          if (ur.InterfaceIndex == aa->IfIndex &&
              ur.Address.si_family == AF_INET &&
              ur.Address.Ipv4.sin_addr.s_addr == uSin->sin_addr.s_addr) {
            skipAsSource = (ur.SkipAsSource != 0);
            break;
          }
        }
      }
      napi_value uObj{};
      g_napi.create_object(env, &uObj);
      SetProp(env, uObj, "ip", MakeStr(env, ipStr));
      SetProp(env, uObj, "prefixLen", MakeUint32(env, ua->OnLinkPrefixLength));
      SetProp(env, uObj, "dadState", MakeInt32(env, static_cast<int32_t>(ua->DadState)));
      SetProp(env, uObj, "skipAsSource", MakeBool(env, skipAsSource));
      g_napi.set_element(env, uaddrs, uIdx++, uObj);
    }

    napi_value gws{};
    g_napi.create_array(env, &gws);
    uint32_t gIdx = 0;
    for (auto* gw = aa->FirstGatewayAddress; gw != nullptr; gw = gw->Next) {
      if (!gw->Address.lpSockaddr || gw->Address.lpSockaddr->sa_family != AF_INET) continue;
      std::string gwIp = SockAddrToIpString(gw->Address.lpSockaddr);
      if (!gwIp.empty()) {
        g_napi.set_element(env, gws, gIdx++, MakeStr(env, gwIp));
      }
    }

    napi_value obj{};
    g_napi.create_object(env, &obj);
    SetProp(env, obj, "ifIndex", MakeUint32(env, aa->IfIndex));
    SetProp(env, obj, "name", MakeStr(env, WideToUtf8(aa->FriendlyName)));
    SetProp(env, obj, "description", MakeStr(env, WideToUtf8(aa->Description)));
    SetProp(env, obj, "ifType", MakeUint32(env, aa->IfType));
    SetProp(env, obj, "operStatus", MakeInt32(env, static_cast<int32_t>(aa->OperStatus)));
    SetProp(env, obj, "transmitLinkSpeedBps", MakeDouble(env, txBps));
    SetProp(env, obj, "receiveLinkSpeedBps", MakeDouble(env, rxBps));
    SetProp(env, obj, "ipv4Metric", MakeUint32(env, aa->Ipv4Metric));
    SetProp(env, obj, "tunnelType", MakeInt32(env, static_cast<int32_t>(aa->TunnelType)));
    SetProp(env, obj, "mediaType", MakeUint32(env, mediaType));
    SetProp(env, obj, "physicalMediumType", MakeUint32(env, physMedia));
    SetProp(env, obj, "hardwareInterface", MakeBool(env, hwIface));
    SetProp(env, obj, "connectorPresent", MakeBool(env, connPresent));
    SetProp(env, obj, "endPointInterface", MakeBool(env, endPointIface));
    SetProp(env, obj, "unicastAddresses", uaddrs);
    SetProp(env, obj, "gateways", gws);
    SetProp(env, obj, "hasDefaultRoute", MakeBool(env, hasDefaultRoute));
    SetProp(env, obj, "defaultRouteMetric", MakeUint32(env, defaultRouteMetric));

    g_napi.set_element(env, arr, arrIdx++, obj);
  }

  if (fwdTable) FreeMibTable(fwdTable);
  if (uniTable) FreeMibTable(uniTable);
  return arr;
}

// ---------------------------------------------------------------------------
// 2. getBestRoute(destIp, ifIndex = 0)
// ---------------------------------------------------------------------------
napi_value GetBestRoute(napi_env env, napi_callback_info info) {
  EnsureWinsock();
  size_t argc = 2;
  napi_value args[2]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    g_napi.throw_error(env, "ERR_ARGS", "getBestRoute(destIp, ifIndex?) requires destIp");
    return nullptr;
  }

  std::string destIp;
  if (!GetStrVal(env, args[0], destIp)) {
    g_napi.throw_error(env, "ERR_ARGS", "destIp must be a string");
    return nullptr;
  }

  uint32_t ifIndex = 0;
  if (argc >= 2) {
    napi_valuetype t{};
    g_napi.typeof_val(env, args[1], &t);
    if (t != napi_undefined && !GetStrictUint32Val(env, args[1], ifIndex)) {
      g_napi.throw_error(env, "ERR_ARGS", "ifIndex must be a 32-bit unsigned integer");
      return nullptr;
    }
  }

  SOCKADDR_INET dst{};
  dst.si_family = AF_INET;
  if (inet_pton(AF_INET, destIp.c_str(), &dst.Ipv4.sin_addr) != 1) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid IPv4 address for destIp");
    return nullptr;
  }

  MIB_IPFORWARD_ROW2 bestRow{};
  SOCKADDR_INET bestSrc{};
  NTSTATUS st = GetBestRoute2(nullptr, static_cast<NET_IFINDEX>(ifIndex), nullptr, &dst, 0, &bestRow, &bestSrc);

  napi_value out{};
  g_napi.create_object(env, &out);
  SetProp(env, out, "status", MakeInt32(env, static_cast<int32_t>(st)));
  SetProp(env, out, "ifIndex", MakeUint32(env, st == NO_ERROR ? bestRow.InterfaceIndex : 0));
  SetProp(env, out, "srcIp", MakeStr(env, st == NO_ERROR ? SockAddrToIpString(reinterpret_cast<const sockaddr*>(&bestSrc)) : ""));
  SetProp(env, out, "nextHop", MakeStr(env, st == NO_ERROR ? SockAddrToIpString(reinterpret_cast<const sockaddr*>(&bestRow.NextHop)) : ""));
  SetProp(env, out, "metric", MakeUint32(env, st == NO_ERROR ? bestRow.Metric : 0));
  return out;
}

// ---------------------------------------------------------------------------
// 3. pinSocketHandle(handleNumberOrBigInt, ifIndex)
// ---------------------------------------------------------------------------
bool ExtractSocketHandle(napi_env env, napi_value val, SOCKET& outSock) {
  napi_valuetype t{};
  g_napi.typeof_val(env, val, &t);
  if (t == napi_bigint) {
    uint64_t u64 = 0;
    bool lossless = false;
    if (g_napi.get_value_bigint_uint64(env, val, &u64, &lossless) == napi_ok) {
      outSock = static_cast<SOCKET>(u64);
      return true;
    }
  } else if (t == napi_number) {
    int64_t i64 = 0;
    if (g_napi.get_value_int64(env, val, &i64) == napi_ok && i64 >= 0) {
      outSock = static_cast<SOCKET>(i64);
      return true;
    }
  }
  return false;
}

bool ApplyAndVerifyUnicastIf(SOCKET s, uint32_t ifIndex, int& outWsaErr, uint32_t& outVerifiedIdx) {
  outWsaErr = 0;
  outVerifiedIdx = 0;
  DWORD netIdx = htonl(ifIndex);
  if (setsockopt(s, IPPROTO_IP, IP_UNICAST_IF, reinterpret_cast<const char*>(&netIdx), sizeof(netIdx)) != 0) {
    outWsaErr = WSAGetLastError();
    return false;
  }
  DWORD gotIdx = 0;
  int optLen = sizeof(gotIdx);
  if (getsockopt(s, IPPROTO_IP, IP_UNICAST_IF, reinterpret_cast<char*>(&gotIdx), &optLen) != 0) {
    outWsaErr = WSAGetLastError();
    return false;
  }
  outVerifiedIdx = static_cast<uint32_t>(gotIdx);
  return outVerifiedIdx == ifIndex;
}

napi_value PinSocketHandle(napi_env env, napi_callback_info info) {
  EnsureWinsock();
  size_t argc = 2;
  napi_value args[2]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) {
    g_napi.throw_error(env, "ERR_ARGS", "pinSocketHandle(handle, ifIndex) requires 2 arguments");
    return nullptr;
  }

  SOCKET s = INVALID_SOCKET;
  if (!ExtractSocketHandle(env, args[0], s)) {
    g_napi.throw_error(env, "ERR_ARGS", "handle must be a non-negative number or BigInt");
    return nullptr;
  }

  uint32_t ifIndex = 0;
  if (!GetStrictUint32Val(env, args[1], ifIndex) || ifIndex == 0) {
    g_napi.throw_error(env, "ERR_ARGS", "ifIndex must be a positive integer (1..4294967295)");
    return nullptr;
  }

  int wsaErr = 0;
  uint32_t verifiedIdx = 0;
  bool ok = ApplyAndVerifyUnicastIf(s, ifIndex, wsaErr, verifiedIdx);

  napi_value out{};
  g_napi.create_object(env, &out);
  SetProp(env, out, "ok", MakeBool(env, ok));
  SetProp(env, out, "wsaError", MakeInt32(env, wsaErr));
  SetProp(env, out, "verifiedIfIndex", MakeUint32(env, verifiedIdx));
  return out;
}

// ---------------------------------------------------------------------------
// 4. Pinned UDP Socket (createPinnedUdpSocket, udpOnMessage, udpSend, udpClose, udpInfo)
// ---------------------------------------------------------------------------
template <typename Ctx>
struct TsfnSelfRef {
  std::mutex mu;
  Ctx* ctx = nullptr;
};

template <typename Ctx>
void OnTsfnFinalize(napi_env /*env*/, void* finalize_data, void* /*hint*/) {
  std::unique_ptr<std::shared_ptr<TsfnSelfRef<Ctx>>> holder(
      static_cast<std::shared_ptr<TsfnSelfRef<Ctx>>*>(finalize_data));
  if (holder && *holder) {
    std::lock_guard<std::mutex> lock((*holder)->mu);
    if ((*holder)->ctx) {
      std::lock_guard<std::mutex> tlock((*holder)->ctx->tsfnMutex);
      (*holder)->ctx->tsfn = nullptr;
    }
  }
}

struct UdpEvent {
  std::vector<uint8_t> data;
  std::string remoteIp;
  uint16_t remotePort = 0;
  int errorCode = 0;
};

struct UdpSocketCtx;
void EnvCleanupUdpCtx(void* arg);

struct UdpSocketCtx {
  SOCKET sock = INVALID_SOCKET;
  HANDLE stopEvent = nullptr;
  HANDLE sockEvent = nullptr;
  std::thread rxThread;
  napi_env env = nullptr;
  bool cleanupHookRegistered = false;
  napi_threadsafe_function tsfn = nullptr;
  std::shared_ptr<TsfnSelfRef<UdpSocketCtx>> selfRef;
  std::mutex tsfnMutex;
  std::atomic<bool> tsfnRefed{true};
  std::atomic<bool> envCleaning{false};
  std::atomic<bool> closed{false};
  std::mutex closeMutex;
  uint32_t verifiedIfIndex = 0;
  std::string localIp;
  uint16_t localPort = 0;

  void PostEvent(UdpEvent* ev) {
    if (closed.load() || envCleaning.load()) {
      delete ev;
      return;
    }
    napi_threadsafe_function localTsfn = nullptr;
    {
      std::lock_guard<std::mutex> tlock(tsfnMutex);
      localTsfn = tsfn;
    }
    if (!localTsfn || g_napi.call_threadsafe_function(localTsfn, ev, napi_tsfn_nonblocking) != napi_ok) {
      delete ev;
    }
  }

  void Close(bool fromEnvCleanup = false) {
    std::lock_guard<std::mutex> lock(closeMutex);
    if (closed.exchange(true)) {
      if (fromEnvCleanup) {
        cleanupHookRegistered = false;
        env = nullptr;
      }
      return;
    }
    if (fromEnvCleanup) {
      cleanupHookRegistered = false;
      env = nullptr;
    } else if (cleanupHookRegistered && env && g_napi.remove_env_cleanup_hook) {
      cleanupHookRegistered = false;
      napi_env hookEnv = env;
      env = nullptr;
      g_napi.remove_env_cleanup_hook(hookEnv, EnvCleanupUdpCtx, this);
    }
    if (stopEvent) SetEvent(stopEvent);
    if (rxThread.joinable()) {
      rxThread.join();
    }
    if (sock != INVALID_SOCKET) {
      closesocket(sock);
      sock = INVALID_SOCKET;
    }
    napi_threadsafe_function localTsfn = nullptr;
    {
      std::lock_guard<std::mutex> tlock(tsfnMutex);
      localTsfn = tsfn;
      tsfn = nullptr;
    }
    if (localTsfn) {
      g_napi.release_threadsafe_function(localTsfn, napi_tsfn_abort);
    }
    if (sockEvent) {
      WSACloseEvent(sockEvent);
      sockEvent = nullptr;
    }
    if (stopEvent) {
      CloseHandle(stopEvent);
      stopEvent = nullptr;
    }
  }

  ~UdpSocketCtx() {
    Close(false);
    if (selfRef) {
      std::lock_guard<std::mutex> lock(selfRef->mu);
      selfRef->ctx = nullptr;
    }
  }
};

void EnvCleanupUdpCtx(void* arg) {
  auto* ctx = static_cast<UdpSocketCtx*>(arg);
  if (!ctx) return;
  ctx->envCleaning.store(true);
  ctx->Close(true);
}

void FinalizeUdpCtx(napi_env /*env*/, void* data, void* /*hint*/) {
  delete static_cast<UdpSocketCtx*>(data);
}

void CallJsUdpMessage(napi_env env, napi_value jsCb, void* /*context*/, void* data) {
  std::unique_ptr<UdpEvent> ev(static_cast<UdpEvent*>(data));
  if (!env || !jsCb) return;

  napi_value global{};
  g_napi.get_global(env, &global);

  napi_value argv[4]{};
  if (ev->errorCode != 0) {
    g_napi.get_null(env, &argv[0]);
    argv[1] = MakeStr(env, "");
    argv[2] = MakeUint32(env, 0);
    argv[3] = MakeInt32(env, ev->errorCode);
  } else {
    void* bufPtr = nullptr;
    g_napi.create_buffer_copy(env, ev->data.size(), ev->data.empty() ? "" : reinterpret_cast<const void*>(ev->data.data()), &bufPtr, &argv[0]);
    argv[1] = MakeStr(env, ev->remoteIp);
    argv[2] = MakeUint32(env, ev->remotePort);
    argv[3] = MakeInt32(env, 0);
  }
  g_napi.call_function(env, global, jsCb, 4, argv, nullptr);
}

napi_value CreatePinnedUdpSocket(napi_env env, napi_callback_info info) {
  EnsureWinsock();
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    g_napi.throw_error(env, "ERR_ARGS", "createPinnedUdpSocket(options) requires options object");
    return nullptr;
  }

  uint32_t ifIndex = 0;
  std::string localIp;
  uint32_t port = 0;
  bool reuseAddr = false;

  if (!GetNamedUint32(env, args[0], "ifIndex", ifIndex) || ifIndex == 0) {
    g_napi.throw_error(env, "ERR_ARGS", "options.ifIndex must be a positive integer");
    return nullptr;
  }
  if (!GetNamedString(env, args[0], "localIp", localIp) || localIp.empty()) {
    g_napi.throw_error(env, "ERR_ARGS", "options.localIp is required");
    return nullptr;
  }
  bool hasPort = false;
  if (g_napi.has_named_property(env, args[0], "port", &hasPort) == napi_ok && hasPort) {
    napi_value portVal{};
    double portDouble = 0.0;
    napi_valuetype portType{};
    if (g_napi.get_named_property(env, args[0], "port", &portVal) != napi_ok ||
        g_napi.typeof_val(env, portVal, &portType) != napi_ok) {
      g_napi.throw_error(env, "ERR_ARGS", "options.port must be 0..65535");
      return nullptr;
    }
    if (portType != napi_undefined) {
      if (portType != napi_number || g_napi.get_value_double(env, portVal, &portDouble) != napi_ok ||
          portDouble < 0.0 || portDouble > 65535.0 ||
          static_cast<double>(static_cast<uint32_t>(portDouble)) != portDouble) {
        g_napi.throw_error(env, "ERR_ARGS", "options.port must be 0..65535");
        return nullptr;
      }
      port = static_cast<uint32_t>(portDouble);
    }
  }
  GetNamedBool(env, args[0], "reuseAddr", reuseAddr);

  sockaddr_in bindAddr{};
  bindAddr.sin_family = AF_INET;
  bindAddr.sin_port = htons(static_cast<uint16_t>(port));
  if (inet_pton(AF_INET, localIp.c_str(), &bindAddr.sin_addr) != 1) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid IPv4 options.localIp");
    return nullptr;
  }

  SOCKET s = WSASocketW(AF_INET, SOCK_DGRAM, IPPROTO_UDP, nullptr, 0, WSA_FLAG_OVERLAPPED);
  if (s == INVALID_SOCKET) {
    g_napi.throw_error(env, "ERR_WSA_SOCKET", FormatWsaError("WSASocketW UDP failed", WSAGetLastError()).c_str());
    return nullptr;
  }

  if (reuseAddr) {
    BOOL on = TRUE;
    setsockopt(s, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&on), sizeof(on));
  }

  int udpBufBytes = 4 * 1024 * 1024;
  setsockopt(s, SOL_SOCKET, SO_RCVBUF, reinterpret_cast<const char*>(&udpBufBytes), sizeof(udpBufBytes));
  setsockopt(s, SOL_SOCKET, SO_SNDBUF, reinterpret_cast<const char*>(&udpBufBytes), sizeof(udpBufBytes));

  int wsaErr = 0;
  uint32_t verifiedIdx = 0;
  if (!ApplyAndVerifyUnicastIf(s, ifIndex, wsaErr, verifiedIdx)) {
    closesocket(s);
    g_napi.throw_error(env, "ERR_IP_UNICAST_IF", FormatWsaError("IP_UNICAST_IF failed", wsaErr).c_str());
    return nullptr;
  }

  if (bind(s, reinterpret_cast<const sockaddr*>(&bindAddr), sizeof(bindAddr)) != 0) {
    int err = WSAGetLastError();
    closesocket(s);
    g_napi.throw_error(env, "ERR_WSA_BIND", FormatWsaError("UDP bind failed", err).c_str());
    return nullptr;
  }

  sockaddr_in actual{};
  int actualLen = sizeof(actual);
  if (getsockname(s, reinterpret_cast<sockaddr*>(&actual), &actualLen) != 0) {
    int err = WSAGetLastError();
    closesocket(s);
    g_napi.throw_error(env, "ERR_WSA_SOCKNAME", FormatWsaError("getsockname failed", err).c_str());
    return nullptr;
  }

  auto* ctx = new UdpSocketCtx();
  ctx->sock = s;
  ctx->verifiedIfIndex = verifiedIdx;
  ctx->localIp = SockAddrToIpString(reinterpret_cast<const sockaddr*>(&actual));
  ctx->localPort = ntohs(actual.sin_port);

  napi_value ext{};
  g_napi.create_external(env, ctx, FinalizeUdpCtx, nullptr, &ext);

  napi_value sockNum{};
  g_napi.create_bigint_uint64(env, static_cast<uint64_t>(s), &sockNum);

  napi_value out{};
  g_napi.create_object(env, &out);
  SetProp(env, out, "handle", ext);
  SetProp(env, out, "socketHandle", sockNum);
  SetProp(env, out, "localIp", MakeStr(env, ctx->localIp));
  SetProp(env, out, "localPort", MakeUint32(env, ctx->localPort));
  SetProp(env, out, "verifiedIfIndex", MakeUint32(env, ctx->verifiedIfIndex));
  return out;
}

napi_value UdpOnMessage(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) {
    g_napi.throw_error(env, "ERR_ARGS", "udpOnMessage(handle, callback) requires 2 arguments");
    return nullptr;
  }

  void* rawPtr = nullptr;
  if (g_napi.get_value_external(env, args[0], &rawPtr) != napi_ok || !rawPtr) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid UDP handle");
    return nullptr;
  }
  auto* ctx = static_cast<UdpSocketCtx*>(rawPtr);
  if (ctx->closed.load() || ctx->sock == INVALID_SOCKET) {
    g_napi.throw_error(env, "ERR_CLOSED", "UDP socket is closed");
    return nullptr;
  }
  if (ctx->tsfn != nullptr) {
    g_napi.throw_error(env, "ERR_STATE", "udpOnMessage already attached");
    return nullptr;
  }

  ctx->stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  ctx->sockEvent = WSACreateEvent();
  if (!ctx->stopEvent || !ctx->sockEvent ||
      WSAEventSelect(ctx->sock, ctx->sockEvent, FD_READ | FD_CLOSE) != 0) {
    int err = WSAGetLastError();
    if (ctx->sockEvent) { WSACloseEvent(ctx->sockEvent); ctx->sockEvent = nullptr; }
    if (ctx->stopEvent) { CloseHandle(ctx->stopEvent); ctx->stopEvent = nullptr; }
    g_napi.throw_error(env, "ERR_WSA_EVENT", FormatWsaError("WSAEventSelect failed", err).c_str());
    return nullptr;
  }

  ctx->selfRef = std::make_shared<TsfnSelfRef<UdpSocketCtx>>();
  ctx->selfRef->ctx = ctx;
  auto* tsfnHolder = new std::shared_ptr<TsfnSelfRef<UdpSocketCtx>>(ctx->selfRef);

  napi_value resName = MakeStr(env, "CampusUdpRecv");
  if (g_napi.create_threadsafe_function(env, args[1], nullptr, resName, 0, 1,
                                        tsfnHolder, OnTsfnFinalize<UdpSocketCtx>,
                                        ctx, CallJsUdpMessage, &ctx->tsfn) != napi_ok) {
    delete tsfnHolder;
    WSACloseEvent(ctx->sockEvent); ctx->sockEvent = nullptr;
    CloseHandle(ctx->stopEvent); ctx->stopEvent = nullptr;
    g_napi.throw_error(env, "ERR_TSFN", "napi_create_threadsafe_function failed");
    return nullptr;
  }

  ctx->env = env;
  ctx->tsfnRefed.store(true);
  if (g_napi.add_env_cleanup_hook &&
      g_napi.add_env_cleanup_hook(env, EnvCleanupUdpCtx, ctx) == napi_ok) {
    ctx->cleanupHookRegistered = true;
  }

  ctx->rxThread = std::thread([ctx]() {
    HANDLE handles[2] = {ctx->stopEvent, ctx->sockEvent};
    std::vector<uint8_t> rxBuf(65536);
    while (!ctx->closed.load()) {
      DWORD wait = WSAWaitForMultipleEvents(2, handles, FALSE, WSA_INFINITE, FALSE);
      if (wait == WAIT_OBJECT_0 || ctx->closed.load()) break;
      if (wait != WAIT_OBJECT_0 + 1) break;

      WSANETWORKEVENTS netEv{};
      if (WSAEnumNetworkEvents(ctx->sock, ctx->sockEvent, &netEv) != 0) break;

      if (netEv.lNetworkEvents & FD_READ) {
        for (;;) {
          if (ctx->closed.load()) break;
          sockaddr_in from{};
          int fromLen = sizeof(from);
          int n = recvfrom(ctx->sock, reinterpret_cast<char*>(rxBuf.data()), static_cast<int>(rxBuf.size()), 0,
                           reinterpret_cast<sockaddr*>(&from), &fromLen);
          if (n == SOCKET_ERROR) {
            int err = WSAGetLastError();
            if (err == WSAEWOULDBLOCK) break;
            if (!ctx->closed.load()) {
              auto* ev = new UdpEvent();
              ev->errorCode = err;
              ctx->PostEvent(ev);
            }
            break;
          }
          auto* ev = new UdpEvent();
          ev->data.assign(rxBuf.begin(), rxBuf.begin() + n);
          ev->remoteIp = SockAddrToIpString(reinterpret_cast<const sockaddr*>(&from));
          ev->remotePort = ntohs(from.sin_port);
          ctx->PostEvent(ev);
        }
      }
      if (netEv.lNetworkEvents & FD_CLOSE) {
        break;
      }
    }
  });

  napi_value undef{};
  g_napi.get_undefined(env, &undef);
  return undef;
}

napi_value UdpSend(napi_env env, napi_callback_info info) {
  size_t argc = 4;
  napi_value args[4]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 4) {
    g_napi.throw_error(env, "ERR_ARGS", "udpSend(handle, buffer, port, host) requires 4 arguments");
    return nullptr;
  }

  void* rawPtr = nullptr;
  if (g_napi.get_value_external(env, args[0], &rawPtr) != napi_ok || !rawPtr) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid UDP handle");
    return nullptr;
  }
  auto* ctx = static_cast<UdpSocketCtx*>(rawPtr);
  if (ctx->closed.load() || ctx->sock == INVALID_SOCKET) {
    g_napi.throw_error(env, "ERR_CLOSED", "UDP socket is closed");
    return nullptr;
  }

  void* bufData = nullptr;
  size_t bufLen = 0;
  bool isBuf = false;
  g_napi.is_buffer(env, args[1], &isBuf);
  if (!isBuf || g_napi.get_buffer_info(env, args[1], &bufData, &bufLen) != napi_ok) {
    g_napi.throw_error(env, "ERR_ARGS", "Second argument must be a Buffer");
    return nullptr;
  }

  uint32_t port = 0;
  if (!GetStrictUint32Val(env, args[2], port) || port == 0 || port > 65535) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid UDP destination port");
    return nullptr;
  }

  std::string host;
  if (!GetStrVal(env, args[3], host)) {
    g_napi.throw_error(env, "ERR_ARGS", "host must be an IPv4 string");
    return nullptr;
  }

  sockaddr_in dst{};
  dst.sin_family = AF_INET;
  dst.sin_port = htons(static_cast<uint16_t>(port));
  if (inet_pton(AF_INET, host.c_str(), &dst.sin_addr) != 1) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid destination IPv4 address");
    return nullptr;
  }

  int sent = sendto(ctx->sock, static_cast<const char*>(bufData), static_cast<int>(bufLen), 0,
                    reinterpret_cast<const sockaddr*>(&dst), sizeof(dst));
  if (sent == SOCKET_ERROR) {
    int err = WSAGetLastError();
    g_napi.throw_error(env, "ERR_WSA_SENDTO", FormatWsaError("sendto failed", err).c_str());
    return nullptr;
  }
  return MakeInt32(env, sent);
}

napi_value UdpClose(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) {
    void* rawPtr = nullptr;
    if (g_napi.get_value_external(env, args[0], &rawPtr) == napi_ok && rawPtr) {
      static_cast<UdpSocketCtx*>(rawPtr)->Close();
    }
  }
  napi_value undef{};
  g_napi.get_undefined(env, &undef);
  return undef;
}

napi_value UdpInfo(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    g_napi.throw_error(env, "ERR_ARGS", "udpInfo(handle) requires handle");
    return nullptr;
  }
  void* rawPtr = nullptr;
  if (g_napi.get_value_external(env, args[0], &rawPtr) != napi_ok || !rawPtr) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid UDP handle");
    return nullptr;
  }
  auto* ctx = static_cast<UdpSocketCtx*>(rawPtr);
  DWORD gotIdx = 0;
  int optLen = sizeof(gotIdx);
  if (!ctx->closed.load() && ctx->sock != INVALID_SOCKET) {
    getsockopt(ctx->sock, IPPROTO_IP, IP_UNICAST_IF, reinterpret_cast<char*>(&gotIdx), &optLen);
  }
  napi_value out{};
  g_napi.create_object(env, &out);
  SetProp(env, out, "localIp", MakeStr(env, ctx->localIp));
  SetProp(env, out, "localPort", MakeUint32(env, ctx->localPort));
  SetProp(env, out, "verifiedIfIndex", MakeUint32(env, ctx->closed.load() ? ctx->verifiedIfIndex : static_cast<uint32_t>(gotIdx)));
  SetProp(env, out, "closed", MakeBool(env, ctx->closed.load()));
  return out;
}

// ---------------------------------------------------------------------------
// 5. Pinned TCP Connection (createPinnedTcpConnection, tcpOnData, tcpSend, tcpClose)
// ---------------------------------------------------------------------------
struct TcpEvent {
  int kind = 0; // 0 = data, 1 = eof, 2 = error
  std::vector<uint8_t> data;
  int errorCode = 0;
};

struct TcpSocketCtx;
void EnvCleanupTcpCtx(void* arg);

struct TcpSocketCtx {
  SOCKET sock = INVALID_SOCKET;
  HANDLE stopEvent = nullptr;
  HANDLE sockEvent = nullptr;
  std::thread rxThread;
  napi_env env = nullptr;
  bool cleanupHookRegistered = false;
  napi_threadsafe_function tsfn = nullptr;
  std::shared_ptr<TsfnSelfRef<TcpSocketCtx>> selfRef;
  std::mutex tsfnMutex;
  std::atomic<bool> tsfnRefed{true};
  std::atomic<bool> envCleaning{false};
  std::atomic<bool> closed{false};
  std::atomic<bool> sendShutdown{false};
  std::mutex closeMutex;
  std::mutex sendMutex;
  uint32_t verifiedIfIndex = 0;
  std::string localIp;
  uint16_t localPort = 0;
  std::string remoteIp;
  uint16_t remotePort = 0;

  void PostEvent(TcpEvent* ev) {
    if (closed.load() || envCleaning.load()) {
      delete ev;
      return;
    }
    napi_threadsafe_function localTsfn = nullptr;
    {
      std::lock_guard<std::mutex> tlock(tsfnMutex);
      localTsfn = tsfn;
    }
    if (!localTsfn || g_napi.call_threadsafe_function(localTsfn, ev, napi_tsfn_nonblocking) != napi_ok) {
      delete ev;
    }
  }

  void Close(bool fromEnvCleanup = false) {
    std::lock_guard<std::mutex> lock(closeMutex);
    if (closed.exchange(true)) {
      if (fromEnvCleanup) {
        cleanupHookRegistered = false;
        env = nullptr;
      }
      return;
    }
    if (fromEnvCleanup) {
      cleanupHookRegistered = false;
      env = nullptr;
    } else if (cleanupHookRegistered && env && g_napi.remove_env_cleanup_hook) {
      cleanupHookRegistered = false;
      napi_env hookEnv = env;
      env = nullptr;
      g_napi.remove_env_cleanup_hook(hookEnv, EnvCleanupTcpCtx, this);
    }
    if (stopEvent) SetEvent(stopEvent);
    if (rxThread.joinable()) {
      rxThread.join();
    }
    if (sock != INVALID_SOCKET) {
      closesocket(sock);
      sock = INVALID_SOCKET;
    }
    napi_threadsafe_function localTsfn = nullptr;
    {
      std::lock_guard<std::mutex> tlock(tsfnMutex);
      localTsfn = tsfn;
      tsfn = nullptr;
    }
    if (localTsfn) {
      g_napi.release_threadsafe_function(localTsfn, napi_tsfn_abort);
    }
    if (sockEvent) {
      WSACloseEvent(sockEvent);
      sockEvent = nullptr;
    }
    if (stopEvent) {
      CloseHandle(stopEvent);
      stopEvent = nullptr;
    }
  }

  ~TcpSocketCtx() {
    Close(false);
    if (selfRef) {
      std::lock_guard<std::mutex> lock(selfRef->mu);
      selfRef->ctx = nullptr;
    }
  }
};

void EnvCleanupTcpCtx(void* arg) {
  auto* ctx = static_cast<TcpSocketCtx*>(arg);
  if (!ctx) return;
  ctx->envCleaning.store(true);
  ctx->Close(true);
}

void FinalizeTcpCtx(napi_env /*env*/, void* data, void* /*hint*/) {
  delete static_cast<TcpSocketCtx*>(data);
}

void CallJsTcpData(napi_env env, napi_value jsCb, void* /*context*/, void* data) {
  std::unique_ptr<TcpEvent> ev(static_cast<TcpEvent*>(data));
  if (!env || !jsCb) return;

  napi_value global{};
  g_napi.get_global(env, &global);

  napi_value argv[3]{};
  argv[0] = MakeInt32(env, ev->kind);
  if (ev->kind == 0) {
    void* bufPtr = nullptr;
    g_napi.create_buffer_copy(env, ev->data.size(), ev->data.empty() ? "" : reinterpret_cast<const void*>(ev->data.data()), &bufPtr, &argv[1]);
  } else {
    g_napi.get_null(env, &argv[1]);
  }
  argv[2] = MakeInt32(env, ev->errorCode);
  g_napi.call_function(env, global, jsCb, 3, argv, nullptr);
}

struct TcpConnectWork {
  napi_async_work work = nullptr;
  napi_deferred deferred = nullptr;
  uint32_t ifIndex = 0;
  std::string localIp;
  std::string host;
  uint32_t port = 0;
  uint32_t timeoutMs = 2000;

  bool ok = false;
  int wsaError = 0;
  std::string errorCode;
  std::string errorMsg;
  TcpSocketCtx* ctx = nullptr;
};

void ExecuteTcpConnect(napi_env /*env*/, void* data) {
  auto* w = static_cast<TcpConnectWork*>(data);

  sockaddr_in bindAddr{};
  bindAddr.sin_family = AF_INET;
  bindAddr.sin_port = 0;
  if (inet_pton(AF_INET, w->localIp.c_str(), &bindAddr.sin_addr) != 1) {
    w->errorCode = "ERR_ARGS";
    w->errorMsg = "Invalid IPv4 localIp";
    return;
  }

  sockaddr_in dstAddr{};
  dstAddr.sin_family = AF_INET;
  dstAddr.sin_port = htons(static_cast<uint16_t>(w->port));
  if (inet_pton(AF_INET, w->host.c_str(), &dstAddr.sin_addr) != 1) {
    w->errorCode = "ERR_ARGS";
    w->errorMsg = "host must be a valid IPv4 address";
    return;
  }

  SOCKET s = WSASocketW(AF_INET, SOCK_STREAM, IPPROTO_TCP, nullptr, 0, WSA_FLAG_OVERLAPPED);
  if (s == INVALID_SOCKET) {
    w->wsaError = WSAGetLastError();
    w->errorCode = "ERR_WSA_SOCKET";
    w->errorMsg = FormatWsaError("WSASocketW TCP failed", w->wsaError);
    return;
  }

  BOOL noDelay = TRUE;
  setsockopt(s, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&noDelay), sizeof(noDelay));

  int wsaErr = 0;
  uint32_t verifiedIdx = 0;
  if (!ApplyAndVerifyUnicastIf(s, w->ifIndex, wsaErr, verifiedIdx)) {
    closesocket(s);
    w->wsaError = wsaErr;
    w->errorCode = "ERR_IP_UNICAST_IF";
    w->errorMsg = FormatWsaError("IP_UNICAST_IF failed", wsaErr);
    return;
  }

  if (bind(s, reinterpret_cast<const sockaddr*>(&bindAddr), sizeof(bindAddr)) != 0) {
    w->wsaError = WSAGetLastError();
    closesocket(s);
    w->errorCode = "ERR_WSA_BIND";
    w->errorMsg = FormatWsaError("TCP bind failed", w->wsaError);
    return;
  }

  u_long nonBlocking = 1;
  ioctlsocket(s, FIONBIO, &nonBlocking);

  int rc = connect(s, reinterpret_cast<const sockaddr*>(&dstAddr), sizeof(dstAddr));
  if (rc == SOCKET_ERROR) {
    int err = WSAGetLastError();
    if (err != WSAEWOULDBLOCK) {
      closesocket(s);
      w->wsaError = err;
      w->errorCode = "ERR_TCP_CONNECT";
      w->errorMsg = FormatWsaError("TCP connect failed", err);
      return;
    }

    fd_set writeFds, errFds;
    FD_ZERO(&writeFds);
    FD_ZERO(&errFds);
    FD_SET(s, &writeFds);
    FD_SET(s, &errFds);
    timeval tv{};
    tv.tv_sec = static_cast<long>(w->timeoutMs / 1000);
    tv.tv_usec = static_cast<long>((w->timeoutMs % 1000) * 1000);

    int sel = select(0, nullptr, &writeFds, &errFds, &tv);
    if (sel == 0) {
      closesocket(s);
      w->wsaError = WSAETIMEDOUT;
      w->errorCode = "ERR_TIMEOUT";
      w->errorMsg = "TCP connect timed out";
      return;
    }
    if (sel == SOCKET_ERROR) {
      w->wsaError = WSAGetLastError();
      closesocket(s);
      w->errorCode = "ERR_TCP_CONNECT";
      w->errorMsg = FormatWsaError("TCP select failed", w->wsaError);
      return;
    }

    int soErr = 0;
    int soLen = sizeof(soErr);
    getsockopt(s, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&soErr), &soLen);
    if (soErr != 0) {
      closesocket(s);
      w->wsaError = soErr;
      w->errorCode = (soErr == WSAECONNREFUSED) ? "ECONNREFUSED" : "ERR_TCP_CONNECT";
      w->errorMsg = FormatWsaError("TCP connect failed", soErr);
      return;
    }
  }

  sockaddr_in actual{};
  int actualLen = sizeof(actual);
  getsockname(s, reinterpret_cast<sockaddr*>(&actual), &actualLen);

  auto* ctx = new TcpSocketCtx();
  ctx->sock = s;
  ctx->verifiedIfIndex = verifiedIdx;
  ctx->localIp = SockAddrToIpString(reinterpret_cast<const sockaddr*>(&actual));
  ctx->localPort = ntohs(actual.sin_port);
  ctx->remoteIp = w->host;
  ctx->remotePort = static_cast<uint16_t>(w->port);

  w->ctx = ctx;
  w->ok = true;
}

void CompleteTcpConnect(napi_env env, napi_status status, void* data) {
  std::unique_ptr<TcpConnectWork> w(static_cast<TcpConnectWork*>(data));
  if (status != napi_ok || !w->ok || !w->ctx) {
    if (w->ctx) delete w->ctx;
    napi_value err = MakeError(env, w->errorCode.empty() ? "ERR_TCP_CONNECT" : w->errorCode.c_str(),
                               w->errorMsg.empty() ? "TCP connect failed" : w->errorMsg);
    SetProp(env, err, "wsaError", MakeInt32(env, w->wsaError));
    g_napi.reject_deferred(env, w->deferred, err);
  } else {
    napi_value ext{};
    g_napi.create_external(env, w->ctx, FinalizeTcpCtx, nullptr, &ext);
    napi_value sockNum{};
    g_napi.create_bigint_uint64(env, static_cast<uint64_t>(w->ctx->sock), &sockNum);

    napi_value obj{};
    g_napi.create_object(env, &obj);
    SetProp(env, obj, "handle", ext);
    SetProp(env, obj, "socketHandle", sockNum);
    SetProp(env, obj, "localIp", MakeStr(env, w->ctx->localIp));
    SetProp(env, obj, "localPort", MakeUint32(env, w->ctx->localPort));
    SetProp(env, obj, "remoteIp", MakeStr(env, w->ctx->remoteIp));
    SetProp(env, obj, "remotePort", MakeUint32(env, w->ctx->remotePort));
    SetProp(env, obj, "verifiedIfIndex", MakeUint32(env, w->ctx->verifiedIfIndex));
    g_napi.resolve_deferred(env, w->deferred, obj);
  }
  g_napi.delete_async_work(env, w->work);
}

napi_value CreatePinnedTcpConnection(napi_env env, napi_callback_info info) {
  EnsureWinsock();
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    g_napi.throw_error(env, "ERR_ARGS", "createPinnedTcpConnection(options) requires options");
    return nullptr;
  }

  auto* w = new TcpConnectWork();
  if (!GetNamedUint32(env, args[0], "ifIndex", w->ifIndex) || w->ifIndex == 0) {
    delete w;
    g_napi.throw_error(env, "ERR_ARGS", "options.ifIndex must be a positive integer");
    return nullptr;
  }
  if (!GetNamedString(env, args[0], "localIp", w->localIp) || w->localIp.empty()) {
    delete w;
    g_napi.throw_error(env, "ERR_ARGS", "options.localIp is required");
    return nullptr;
  }
  if (!GetNamedString(env, args[0], "host", w->host) || w->host.empty()) {
    delete w;
    g_napi.throw_error(env, "ERR_ARGS", "options.host is required");
    return nullptr;
  }
  if (!GetNamedUint32(env, args[0], "port", w->port) || w->port == 0 || w->port > 65535) {
    delete w;
    g_napi.throw_error(env, "ERR_ARGS", "options.port must be 1..65535");
    return nullptr;
  }
  GetNamedUint32(env, args[0], "timeoutMs", w->timeoutMs);
  if (w->timeoutMs == 0) w->timeoutMs = 2000;

  napi_value promise{};
  if (g_napi.create_promise(env, &w->deferred, &promise) != napi_ok) {
    delete w;
    g_napi.throw_error(env, "ERR_PROMISE", "napi_create_promise failed");
    return nullptr;
  }

  napi_value resName = MakeStr(env, "CampusTcpConnect");
  if (g_napi.create_async_work(env, nullptr, resName, ExecuteTcpConnect, CompleteTcpConnect, w, &w->work) != napi_ok ||
      g_napi.queue_async_work(env, w->work) != napi_ok) {
    if (w->work) g_napi.delete_async_work(env, w->work);
    delete w;
    g_napi.throw_error(env, "ERR_ASYNC", "Failed to queue TCP connect");
    return nullptr;
  }
  return promise;
}

napi_value TcpOnData(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) {
    g_napi.throw_error(env, "ERR_ARGS", "tcpOnData(handle, callback) requires 2 arguments");
    return nullptr;
  }

  void* rawPtr = nullptr;
  if (g_napi.get_value_external(env, args[0], &rawPtr) != napi_ok || !rawPtr) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid TCP handle");
    return nullptr;
  }
  auto* ctx = static_cast<TcpSocketCtx*>(rawPtr);
  if (ctx->closed.load() || ctx->sock == INVALID_SOCKET) {
    g_napi.throw_error(env, "ERR_CLOSED", "TCP socket is closed");
    return nullptr;
  }
  if (ctx->tsfn != nullptr) {
    g_napi.throw_error(env, "ERR_STATE", "tcpOnData already attached");
    return nullptr;
  }

  ctx->stopEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
  ctx->sockEvent = WSACreateEvent();
  if (!ctx->stopEvent || !ctx->sockEvent ||
      WSAEventSelect(ctx->sock, ctx->sockEvent, FD_READ | FD_CLOSE) != 0) {
    int err = WSAGetLastError();
    if (ctx->sockEvent) { WSACloseEvent(ctx->sockEvent); ctx->sockEvent = nullptr; }
    if (ctx->stopEvent) { CloseHandle(ctx->stopEvent); ctx->stopEvent = nullptr; }
    g_napi.throw_error(env, "ERR_WSA_EVENT", FormatWsaError("WSAEventSelect TCP failed", err).c_str());
    return nullptr;
  }

  ctx->selfRef = std::make_shared<TsfnSelfRef<TcpSocketCtx>>();
  ctx->selfRef->ctx = ctx;
  auto* tsfnHolder = new std::shared_ptr<TsfnSelfRef<TcpSocketCtx>>(ctx->selfRef);

  napi_value resName = MakeStr(env, "CampusTcpRecv");
  if (g_napi.create_threadsafe_function(env, args[1], nullptr, resName, 0, 1,
                                        tsfnHolder, OnTsfnFinalize<TcpSocketCtx>,
                                        ctx, CallJsTcpData, &ctx->tsfn) != napi_ok) {
    delete tsfnHolder;
    WSACloseEvent(ctx->sockEvent); ctx->sockEvent = nullptr;
    CloseHandle(ctx->stopEvent); ctx->stopEvent = nullptr;
    g_napi.throw_error(env, "ERR_TSFN", "napi_create_threadsafe_function failed");
    return nullptr;
  }

  ctx->env = env;
  ctx->tsfnRefed.store(true);
  if (g_napi.add_env_cleanup_hook &&
      g_napi.add_env_cleanup_hook(env, EnvCleanupTcpCtx, ctx) == napi_ok) {
    ctx->cleanupHookRegistered = true;
  }

  ctx->rxThread = std::thread([ctx]() {
    HANDLE handles[2] = {ctx->stopEvent, ctx->sockEvent};
    std::vector<uint8_t> rxBuf(65536);
    while (!ctx->closed.load()) {
      DWORD wait = WSAWaitForMultipleEvents(2, handles, FALSE, WSA_INFINITE, FALSE);
      if (wait == WAIT_OBJECT_0 || ctx->closed.load()) break;
      if (wait != WAIT_OBJECT_0 + 1) break;

      WSANETWORKEVENTS netEv{};
      if (WSAEnumNetworkEvents(ctx->sock, ctx->sockEvent, &netEv) != 0) break;

      bool eofSent = false;
      if (netEv.lNetworkEvents & (FD_READ | FD_CLOSE)) {
        for (;;) {
          if (ctx->closed.load()) break;
          int n = recv(ctx->sock, reinterpret_cast<char*>(rxBuf.data()), static_cast<int>(rxBuf.size()), 0);
          if (n > 0) {
            auto* ev = new TcpEvent();
            ev->kind = 0;
            ev->data.assign(rxBuf.begin(), rxBuf.begin() + n);
            ctx->PostEvent(ev);
          } else if (n == 0) {
            eofSent = true;
            if (!ctx->closed.load()) {
              auto* ev = new TcpEvent();
              ev->kind = 1;
              ctx->PostEvent(ev);
            }
            break;
          } else {
            int err = WSAGetLastError();
            if (err == WSAEWOULDBLOCK) break;
            if (!ctx->closed.load()) {
              auto* ev = new TcpEvent();
              ev->kind = 2;
              ev->errorCode = err;
              ctx->PostEvent(ev);
            }
            eofSent = true;
            break;
          }
        }
      }
      if ((netEv.lNetworkEvents & FD_CLOSE) && !eofSent) {
        int closeErr = netEv.iErrorCode[FD_CLOSE_BIT];
        if (!ctx->closed.load()) {
          auto* ev = new TcpEvent();
          ev->kind = closeErr ? 2 : 1;
          ev->errorCode = closeErr;
          ctx->PostEvent(ev);
        }
        break;
      }
      if (eofSent) break;
    }
  });

  napi_value undef{};
  g_napi.get_undefined(env, &undef);
  return undef;
}

napi_value TcpSend(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 2) {
    g_napi.throw_error(env, "ERR_ARGS", "tcpSend(handle, buffer) requires 2 arguments");
    return nullptr;
  }

  void* rawPtr = nullptr;
  if (g_napi.get_value_external(env, args[0], &rawPtr) != napi_ok || !rawPtr) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid TCP handle");
    return nullptr;
  }
  auto* ctx = static_cast<TcpSocketCtx*>(rawPtr);
  if (ctx->closed.load() || ctx->sock == INVALID_SOCKET) {
    g_napi.throw_error(env, "ERR_CLOSED", "TCP socket is closed");
    return nullptr;
  }

  void* bufData = nullptr;
  size_t bufLen = 0;
  bool isBuf = false;
  g_napi.is_buffer(env, args[1], &isBuf);
  if (!isBuf || g_napi.get_buffer_info(env, args[1], &bufData, &bufLen) != napi_ok) {
    g_napi.throw_error(env, "ERR_ARGS", "Second argument must be a Buffer");
    return nullptr;
  }

  std::lock_guard<std::mutex> lock(ctx->sendMutex);
  const char* ptr = static_cast<const char*>(bufData);
  size_t remaining = bufLen;
  while (remaining > 0) {
    if (ctx->closed.load() || ctx->sock == INVALID_SOCKET) {
      g_napi.throw_error(env, "ERR_CLOSED", "TCP socket closed during send");
      return nullptr;
    }
    int chunkLen = static_cast<int>(remaining > 1048576 ? 1048576 : remaining);
    int sent = send(ctx->sock, ptr, chunkLen, 0);
    if (sent > 0) {
      ptr += sent;
      remaining -= static_cast<size_t>(sent);
    } else {
      int err = WSAGetLastError();
      if (err == WSAEWOULDBLOCK) {
        fd_set wfds;
        FD_ZERO(&wfds);
        FD_SET(ctx->sock, &wfds);
        timeval tv{2, 0};
        if (select(0, nullptr, &wfds, nullptr, &tv) <= 0) {
          g_napi.throw_error(env, "ERR_WSA_SEND", "TCP send timed out");
          return nullptr;
        }
        continue;
      }
      g_napi.throw_error(env, "ERR_WSA_SEND", FormatWsaError("TCP send failed", err).c_str());
      return nullptr;
    }
  }
  return MakeUint32(env, static_cast<uint32_t>(bufLen));
}

napi_value TcpShutdownSend(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc < 1) {
    g_napi.throw_error(env, "ERR_ARGS", "tcpShutdownSend(handle) requires handle");
    return nullptr;
  }
  void* rawPtr = nullptr;
  if (g_napi.get_value_external(env, args[0], &rawPtr) != napi_ok || !rawPtr) {
    g_napi.throw_error(env, "ERR_ARGS", "Invalid TCP handle");
    return nullptr;
  }
  auto* ctx = static_cast<TcpSocketCtx*>(rawPtr);
  if (!ctx->closed.load() && ctx->sock != INVALID_SOCKET && !ctx->sendShutdown.exchange(true)) {
    std::lock_guard<std::mutex> lock(ctx->sendMutex);
    if (!ctx->closed.load() && ctx->sock != INVALID_SOCKET) {
      shutdown(ctx->sock, SD_SEND);
    }
  }
  napi_value undef{};
  g_napi.get_undefined(env, &undef);
  return undef;
}

napi_value TcpSetRef(napi_env env, napi_callback_info info) {
  size_t argc = 2;
  napi_value args[2]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 2) {
    void* rawPtr = nullptr;
    bool shouldRef = true;
    if (g_napi.get_value_external(env, args[0], &rawPtr) == napi_ok && rawPtr &&
        g_napi.get_value_bool(env, args[1], &shouldRef) == napi_ok) {
      auto* ctx = static_cast<TcpSocketCtx*>(rawPtr);
      if (!ctx->closed.load() && !ctx->envCleaning.load()) {
        std::lock_guard<std::mutex> tlock(ctx->tsfnMutex);
        if (!ctx->closed.load() && !ctx->envCleaning.load() && ctx->tsfn) {
          if (shouldRef) {
            bool expected = false;
            if (ctx->tsfnRefed.compare_exchange_strong(expected, true) && g_napi.ref_threadsafe_function) {
              g_napi.ref_threadsafe_function(env, ctx->tsfn);
            }
          } else {
            bool expected = true;
            if (ctx->tsfnRefed.compare_exchange_strong(expected, false) && g_napi.unref_threadsafe_function) {
              g_napi.unref_threadsafe_function(env, ctx->tsfn);
            }
          }
        }
      }
    }
  }
  napi_value undef{};
  g_napi.get_undefined(env, &undef);
  return undef;
}

napi_value TcpClose(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);
  if (argc >= 1) {
    void* rawPtr = nullptr;
    if (g_napi.get_value_external(env, args[0], &rawPtr) == napi_ok && rawPtr) {
      static_cast<TcpSocketCtx*>(rawPtr)->Close();
    }
  }
  napi_value undef{};
  g_napi.get_undefined(env, &undef);
  return undef;
}

// ---------------------------------------------------------------------------
// 6. checkPublicFirewall({ ports, exePaths }) via INetFwPolicy2 COM
// ---------------------------------------------------------------------------
std::string ToLowerAscii(std::string s) {
  for (char& ch : s) ch = static_cast<char>(std::tolower(static_cast<unsigned char>(ch)));
  return s;
}

bool PortListMatches(const std::string& localPorts, uint32_t targetPort) {
  if (localPorts.empty()) return false;
  if (localPorts == "*") return true;
  std::string targetStr = std::to_string(targetPort);
  size_t start = 0;
  while (start < localPorts.size()) {
    size_t comma = localPorts.find(',', start);
    std::string tok = (comma == std::string::npos) ? localPorts.substr(start) : localPorts.substr(start, comma - start);
    // trim spaces
    size_t a = tok.find_first_not_of(" \t");
    size_t b = tok.find_last_not_of(" \t");
    if (a != std::string::npos) {
      tok = tok.substr(a, b - a + 1);
      if (tok == "*" || tok == targetStr) return true;
      size_t dash = tok.find('-');
      if (dash != std::string::npos) {
        uint32_t lo = static_cast<uint32_t>(std::strtoul(tok.substr(0, dash).c_str(), nullptr, 10));
        uint32_t hi = static_cast<uint32_t>(std::strtoul(tok.substr(dash + 1).c_str(), nullptr, 10));
        if (targetPort >= lo && targetPort <= hi) return true;
      }
    }
    if (comma == std::string::npos) break;
    start = comma + 1;
  }
  return false;
}

napi_value CheckPublicFirewall(napi_env env, napi_callback_info info) {
  size_t argc = 1;
  napi_value args[1]{};
  g_napi.get_cb_info(env, info, &argc, args, nullptr, nullptr);

  std::vector<uint32_t> ports;
  std::vector<std::string> exePaths;

  if (argc >= 1) {
    bool hasPorts = false;
    g_napi.has_named_property(env, args[0], "ports", &hasPorts);
    if (hasPorts) {
      napi_value portsVal{};
      g_napi.get_named_property(env, args[0], "ports", &portsVal);
      bool isArr = false;
      g_napi.is_array(env, portsVal, &isArr);
      if (isArr) {
        uint32_t len = 0;
        g_napi.get_array_length(env, portsVal, &len);
        for (uint32_t i = 0; i < len; ++i) {
          napi_value el{};
          uint32_t p = 0;
          g_napi.get_element(env, portsVal, i, &el);
          if (g_napi.get_value_uint32(env, el, &p) == napi_ok && p > 0) {
            ports.push_back(p);
          }
        }
      }
    }

    bool hasExe = false;
    g_napi.has_named_property(env, args[0], "exePaths", &hasExe);
    if (hasExe) {
      napi_value exeVal{};
      g_napi.get_named_property(env, args[0], "exePaths", &exeVal);
      bool isArr = false;
      g_napi.is_array(env, exeVal, &isArr);
      if (isArr) {
        uint32_t len = 0;
        g_napi.get_array_length(env, exeVal, &len);
        for (uint32_t i = 0; i < len; ++i) {
          napi_value el{};
          std::string s;
          g_napi.get_element(env, exeVal, i, &el);
          if (GetStrVal(env, el, s) && !s.empty()) {
            exePaths.push_back(ToLowerAscii(s));
          }
        }
      }
    }
  }

  HRESULT hrCom = CoInitializeEx(nullptr, COINIT_MULTITHREADED);
  bool didCoInit = (hrCom == S_OK || hrCom == S_FALSE);

  static const CLSID kCLSID_NetFwPolicy2 = { 0xe2b3c97f, 0x6ae1, 0x41ac, { 0x81, 0x7a, 0xf6, 0xf9, 0x21, 0x66, 0xd7, 0xdd } };
  static const IID kIID_INetFwPolicy2 = { 0x98325047, 0xc671, 0x4174, { 0x8d, 0x81, 0xde, 0xfc, 0xd3, 0xf0, 0x31, 0x86 } };

  INetFwPolicy2* policy = nullptr;
  HRESULT hr = CoCreateInstance(kCLSID_NetFwPolicy2, nullptr, CLSCTX_INPROC_SERVER,
                                kIID_INetFwPolicy2, reinterpret_cast<void**>(&policy));

  napi_value out{};
  g_napi.create_object(env, &out);

  if (FAILED(hr) || !policy) {
    if (didCoInit) CoUninitialize();
    SetProp(env, out, "supported", MakeBool(env, false));
    SetProp(env, out, "hresult", MakeInt32(env, static_cast<int32_t>(hr)));
    return out;
  }

  long currentProfiles = 0;
  policy->get_CurrentProfileTypes(&currentProfiles);

  VARIANT_BOOL pubEnabled = VARIANT_FALSE;
  policy->get_FirewallEnabled(NET_FW_PROFILE2_PUBLIC, &pubEnabled);

  NET_FW_ACTION defInbound = NET_FW_ACTION_BLOCK;
  policy->get_DefaultInboundAction(NET_FW_PROFILE2_PUBLIC, &defInbound);

  std::vector<bool> portMatched(ports.size(), false);
  std::vector<bool> exeMatched(exePaths.size(), false);
  std::vector<std::string> matchedNames;

  INetFwRules* rules = nullptr;
  if (SUCCEEDED(policy->get_Rules(&rules)) && rules) {
    IUnknown* unkEnum = nullptr;
    if (SUCCEEDED(rules->get__NewEnum(&unkEnum)) && unkEnum) {
      IEnumVARIANT* enumVar = nullptr;
      if (SUCCEEDED(unkEnum->QueryInterface(__uuidof(IEnumVARIANT), reinterpret_cast<void**>(&enumVar))) && enumVar) {
        VARIANT varRule;
        VariantInit(&varRule);
        ULONG fetched = 0;
        while (enumVar->Next(1, &varRule, &fetched) == S_OK && fetched == 1) {
          if (V_VT(&varRule) == VT_DISPATCH && V_DISPATCH(&varRule)) {
            INetFwRule* rule = nullptr;
            if (SUCCEEDED(V_DISPATCH(&varRule)->QueryInterface(__uuidof(INetFwRule), reinterpret_cast<void**>(&rule))) && rule) {
              VARIANT_BOOL enabled = VARIANT_FALSE;
              NET_FW_RULE_DIRECTION dir = NET_FW_RULE_DIR_OUT;
              NET_FW_ACTION action = NET_FW_ACTION_BLOCK;
              long profiles = 0;

              rule->get_Enabled(&enabled);
              rule->get_Direction(&dir);
              rule->get_Action(&action);
              rule->get_Profiles(&profiles);

              if (enabled == VARIANT_TRUE &&
                  dir == NET_FW_RULE_DIR_IN &&
                  action == NET_FW_ACTION_ALLOW &&
                  ((profiles & NET_FW_PROFILE2_PUBLIC) != 0 || profiles == NET_FW_PROFILE2_ALL)) {
                BSTR bApp = nullptr;
                BSTR bPorts = nullptr;
                BSTR bName = nullptr;
                rule->get_ApplicationName(&bApp);
                rule->get_LocalPorts(&bPorts);
                rule->get_Name(&bName);

                std::string appStr = bApp ? ToLowerAscii(WideToUtf8(bApp)) : "";
                std::string portStr = bPorts ? WideToUtf8(bPorts) : "";
                std::string nameStr = bName ? WideToUtf8(bName) : "";

                bool matchesAnyExe = false;
                for (size_t i = 0; i < exePaths.size(); ++i) {
                  if (!appStr.empty() && appStr == exePaths[i]) {
                    exeMatched[i] = true;
                    matchesAnyExe = true;
                  }
                }

                bool matchedThis = matchesAnyExe;
                // A port is considered covered by a Public inbound rule only if the rule
                // applies globally (empty ApplicationName) or specifically to one of the queried exePaths.
                bool ruleAppliesToTargetApp = appStr.empty() || matchesAnyExe;
                if (ruleAppliesToTargetApp) {
                  for (size_t i = 0; i < ports.size(); ++i) {
                    if (PortListMatches(portStr, ports[i]) || (matchesAnyExe && portStr.empty())) {
                      portMatched[i] = true;
                      matchedThis = true;
                    }
                  }
                }
                if (matchedThis && !nameStr.empty()) {
                  matchedNames.push_back(nameStr);
                }

                if (bApp) SysFreeString(bApp);
                if (bPorts) SysFreeString(bPorts);
                if (bName) SysFreeString(bName);
              }
              rule->Release();
            }
          }
          VariantClear(&varRule);
        }
        enumVar->Release();
      }
      unkEnum->Release();
    }
    rules->Release();
  }

  policy->Release();
  if (didCoInit) CoUninitialize();

  napi_value missingPortsArr{};
  g_napi.create_array(env, &missingPortsArr);
  uint32_t mpIdx = 0;
  for (size_t i = 0; i < ports.size(); ++i) {
    if (!portMatched[i]) {
      g_napi.set_element(env, missingPortsArr, mpIdx++, MakeUint32(env, ports[i]));
    }
  }

  napi_value missingExesArr{};
  g_napi.create_array(env, &missingExesArr);
  uint32_t meIdx = 0;
  for (size_t i = 0; i < exePaths.size(); ++i) {
    if (!exeMatched[i]) {
      g_napi.set_element(env, missingExesArr, meIdx++, MakeStr(env, exePaths[i]));
    }
  }

  napi_value matchedArr{};
  g_napi.create_array(env, &matchedArr);
  for (size_t i = 0; i < matchedNames.size(); ++i) {
    g_napi.set_element(env, matchedArr, static_cast<uint32_t>(i), MakeStr(env, matchedNames[i]));
  }

  SetProp(env, out, "supported", MakeBool(env, true));
  SetProp(env, out, "currentProfiles", MakeInt32(env, static_cast<int32_t>(currentProfiles)));
  SetProp(env, out, "publicProfileActive", MakeBool(env, (currentProfiles & NET_FW_PROFILE2_PUBLIC) != 0));
  SetProp(env, out, "firewallEnabled", MakeBool(env, pubEnabled == VARIANT_TRUE));
  SetProp(env, out, "defaultInboundAction", MakeStr(env, defInbound == NET_FW_ACTION_ALLOW ? "allow" : "block"));
  SetProp(env, out, "matchedRules", matchedArr);
  SetProp(env, out, "missingPorts", missingPortsArr);
  SetProp(env, out, "missingExePaths", missingExesArr);
  return out;
}

} // namespace

// ---------------------------------------------------------------------------
// Module Entrypoint (Node.js N-API v1)
// ---------------------------------------------------------------------------
extern "C" __declspec(dllexport) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  if (!InitNapiTable()) {
    return nullptr;
  }
  EnsureWinsock();

  napi_property_descriptor props[] = {
      {"IP_UNICAST_IF", nullptr, nullptr, nullptr, nullptr, MakeInt32(env, IP_UNICAST_IF), napi_enumerable, nullptr},
      {"enumerateAdapters", nullptr, EnumerateAdapters, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"getBestRoute", nullptr, GetBestRoute, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"pinSocketHandle", nullptr, PinSocketHandle, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createPinnedUdpSocket", nullptr, CreatePinnedUdpSocket, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"udpOnMessage", nullptr, UdpOnMessage, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"udpSend", nullptr, UdpSend, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"udpClose", nullptr, UdpClose, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"udpInfo", nullptr, UdpInfo, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"createPinnedTcpConnection", nullptr, CreatePinnedTcpConnection, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tcpOnData", nullptr, TcpOnData, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tcpSend", nullptr, TcpSend, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tcpShutdownSend", nullptr, TcpShutdownSend, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tcpSetRef", nullptr, TcpSetRef, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"tcpClose", nullptr, TcpClose, nullptr, nullptr, nullptr, napi_default, nullptr},
      {"checkPublicFirewall", nullptr, CheckPublicFirewall, nullptr, nullptr, nullptr, napi_default, nullptr},
  };

  g_napi.define_properties(env, exports, sizeof(props) / sizeof(props[0]), props);
  return exports;
}
