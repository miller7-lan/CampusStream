const WHEEL_STEP = 120;
const MAX_DARWIN_WHEEL_STEPS = 5;
const DARWIN_PIXEL_MULTIPLIER = 1.5;
const DARWIN_ACCUM_RESET_MS = 200;

export function createDarwinWheelAccumulator({ nowFn = () => performance.now() } = {}) {
  let accX = 0;
  let accY = 0;
  let lastMs = 0;

  return {
    reset() {
      accX = 0;
      accY = 0;
      lastMs = 0;
    },
    compute(ev, isDarwin) {
      const rawY = Number(ev?.deltaY || 0);
      const rawX = Number(ev?.deltaX || 0);

      if (!isDarwin) {
        return {
          wheelY: rawY ? Math.round(-Math.sign(rawY) * WHEEL_STEP) : 0,
          wheelX: rawX ? Math.round(Math.sign(rawX) * WHEEL_STEP) : 0,
        };
      }

      if (ev?.deltaMode !== 0) {
        const stepsY = rawY ? (Math.round(-rawY) || -Math.sign(rawY)) : 0;
        const stepsX = rawX ? (Math.round(rawX) || Math.sign(rawX)) : 0;
        return {
          wheelY: stepsY ? stepsY * WHEEL_STEP : 0,
          wheelX: stepsX ? stepsX * WHEEL_STEP : 0,
        };
      }

      const now = nowFn();
      if (now - lastMs > DARWIN_ACCUM_RESET_MS) {
        accX = 0;
        accY = 0;
      }
      lastMs = now;

      const nextY = -rawY * DARWIN_PIXEL_MULTIPLIER;
      const nextX = rawX * DARWIN_PIXEL_MULTIPLIER;
      if (nextY !== 0 && accY !== 0 && Math.sign(nextY) !== Math.sign(accY)) {
        accY = 0;
      }
      if (nextX !== 0 && accX !== 0 && Math.sign(nextX) !== Math.sign(accX)) {
        accX = 0;
      }
      accY += nextY;
      accX += nextX;

      let wheelY = 0;
      if (Math.abs(accY) >= WHEEL_STEP) {
        const stepsY = Math.max(
          -MAX_DARWIN_WHEEL_STEPS,
          Math.min(MAX_DARWIN_WHEEL_STEPS, Math.trunc(accY / WHEEL_STEP))
        );
        wheelY = stepsY ? stepsY * WHEEL_STEP : 0;
        accY -= wheelY;
      }

      let wheelX = 0;
      if (Math.abs(accX) >= WHEEL_STEP) {
        const stepsX = Math.max(
          -MAX_DARWIN_WHEEL_STEPS,
          Math.min(MAX_DARWIN_WHEEL_STEPS, Math.trunc(accX / WHEEL_STEP))
        );
        wheelX = stepsX ? stepsX * WHEEL_STEP : 0;
        accX -= wheelX;
      }

      return { wheelY, wheelX };
    },
  };
}
