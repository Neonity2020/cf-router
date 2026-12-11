///|
pub let action_pass_through : Int32 = 0

///|
pub let action_retry_key_error : Int32 = 1

///|
pub let action_retry_upstream_error : Int32 = 2

///|
let cooldown_401_ms : Double = 86_400_000.0

///|
let cooldown_402_ms : Double = 3_600_000.0

///|
let cooldown_429_default_ms : Double = 60_000.0

///|
let cooldown_429_min_ms : Double = 1_000.0

///|
let cooldown_429_max_ms : Double = 3_600_000.0

///|
let cooldown_5xx_ms : Double = 5_000.0

///|
let cooldown_network_ms : Double = 5_000.0

///|
let default_max_attempts : Int32 = 5

///|
let max_upstream_error_attempts_cap : Int32 = 2

///|
priv struct KeyState {
  mut cooldown_until : Double
  mut last_error : Int32
}

///|
let pool : Array[KeyState] = []

///|
let cursor : Ref[Int] = Ref(0)

///|
/// Idempotently initialize the key pool to `count` entries.
/// Only resets state when the pool length differs from `count`.
pub fn init_pool(count : Int32) -> Unit {
  if count <= 0 {
    pool.clear()
    cursor.val = 0
    return
  }
  if pool.length() != count {
    pool.clear()
    for i = 0; i < count; i = i + 1 {
      pool.push({ cooldown_until: 0.0, last_error: 0, })
    }
    cursor.val = 0
  }
}

///|
/// Reset pool state and cursor (primarily for test isolation).
pub fn reset_pool() -> Unit {
  pool.clear()
  cursor.val = 0
}

///|
/// Compute the maximum attempts allowed for a single request.
pub fn max_attempts_for(configured_max : Int32) -> Int32 {
  let n = pool.length()
  if n == 0 {
    return 0
  }
  let cap = if configured_max > 0 {
    configured_max
  } else {
    default_max_attempts
  }
  if n < cap {
    n
  } else {
    cap
  }
}

///|
/// Maximum upstream/network error attempts allowed per request to prevent pool-wide avalanche.
pub fn max_upstream_error_attempts() -> Int32 {
  max_upstream_error_attempts_cap
}

///|
/// Pick the next available key index in Round-Robin order, or -1 if all are in cooldown.
pub fn pick_key(now_ms : Double) -> Int32 {
  let n = pool.length()
  if n == 0 {
    return -1
  }
  for offset = 0; offset < n; offset = offset + 1 {
    let idx = (cursor.val + offset) % n
    if now_ms >= pool[idx].cooldown_until {
      pool[idx].cooldown_until = 0.0
      pool[idx].last_error = 0
      cursor.val = (idx + 1) % n
      return idx
    }
  }
  -1
}

///|
fn clamp_retry_after_ms(retry_after_ms : Double) -> Double {
  if retry_after_ms <= 0.0 {
    return cooldown_429_default_ms
  }
  if retry_after_ms < cooldown_429_min_ms {
    cooldown_429_min_ms
  } else if retry_after_ms > cooldown_429_max_ms {
    cooldown_429_max_ms
  } else {
    retry_after_ms
  }
}

///|
fn apply_cooldown(
  idx : Int32,
  duration_ms : Double,
  err_code : Int32,
  now_ms : Double,
) -> Unit {
  if idx >= 0 && idx < pool.length() {
    pool[idx].cooldown_until = now_ms + duration_ms
    pool[idx].last_error = err_code
  }
}

///|
/// Classify an upstream HTTP response and update cooldown state if applicable.
/// Returns: 0 = pass-through, 1 = retry key error, 2 = retry upstream error.
pub fn on_upstream_response(
  idx : Int32,
  status : Int32,
  retry_after_ms : Double,
  now_ms : Double,
) -> Int32 {
  if status == 401 {
    apply_cooldown(idx, cooldown_401_ms, 401, now_ms)
    return action_retry_key_error
  }
  if status == 402 {
    apply_cooldown(idx, cooldown_402_ms, 402, now_ms)
    return action_retry_key_error
  }
  if status == 429 {
    let duration = clamp_retry_after_ms(retry_after_ms)
    apply_cooldown(idx, duration, 429, now_ms)
    return action_retry_key_error
  }
  if status >= 500 && status <= 599 {
    apply_cooldown(idx, cooldown_5xx_ms, status, now_ms)
    return action_retry_upstream_error
  }
  action_pass_through
}

///|
/// Record a fetch/network failure on `idx` with a short cooldown and return upstream-error retry action.
pub fn on_network_error(idx : Int32, now_ms : Double) -> Int32 {
  apply_cooldown(idx, cooldown_network_ms, -1, now_ms)
  action_retry_upstream_error
}

///|
/// Return milliseconds until the soonest key becomes available (0.0 if any is available or pool is empty).
pub fn next_available_in_ms(now_ms : Double) -> Double {
  let n = pool.length()
  if n == 0 {
    return 0.0
  }
  let mut min_wait = -1.0
  for i = 0; i < n; i = i + 1 {
    if now_ms >= pool[i].cooldown_until {
      return 0.0
    }
    let remaining = pool[i].cooldown_until - now_ms
    if min_wait < 0.0 || remaining < min_wait {
      min_wait = remaining
    }
  }
  if min_wait < 0.0 {
    0.0
  } else {
    min_wait
  }
}

///|
fn ceil_ms_to_int(ms : Double) -> Int32 {
  if ms <= 0.0 {
    return 0
  }
  let truncated = ms.to_int()
  if ms > truncated.to_double() {
    truncated + 1
  } else {
    truncated
  }
}

///|
/// Build a sanitized JSON status snapshot for GET /_status (never exposes key strings).
pub fn get_pool_status_json(now_ms : Double) -> String {
  let n = pool.length()
  let mut available = 0
  let keys_buf = StringBuilder()
  for i = 0; i < n; i = i + 1 {
    if i > 0 {
      keys_buf.write_string(",")
    }
    let is_avail = now_ms >= pool[i].cooldown_until
    if is_avail {
      available = available + 1
    }
    let remaining_ms = if is_avail {
      0
    } else {
      ceil_ms_to_int(pool[i].cooldown_until - now_ms)
    }
    let last_err = if is_avail { 0 } else { pool[i].last_error }
    let status_str = if is_avail { "available" } else { "cooldown" }
    keys_buf.write_string("{\"index\":")
    keys_buf.write_string(i.to_string())
    keys_buf.write_string(",\"status\":\"")
    keys_buf.write_string(status_str)
    keys_buf.write_string("\",\"remaining_ms\":")
    keys_buf.write_string(remaining_ms.to_string())
    keys_buf.write_string(",\"last_error\":")
    keys_buf.write_string(last_err.to_string())
    keys_buf.write_string("}")
  }
  let next_ms = ceil_ms_to_int(next_available_in_ms(now_ms))
  let buf = StringBuilder()
  buf.write_string("{\"total\":")
  buf.write_string(n.to_string())
  buf.write_string(",\"available\":")
  buf.write_string(available.to_string())
  buf.write_string(",\"cursor\":")
  buf.write_string(cursor.val.to_string())
  buf.write_string(",\"next_available_in_ms\":")
  buf.write_string(next_ms.to_string())
  buf.write_string(",\"keys\":[")
  buf.write_string(keys_buf.to_string())
  buf.write_string("]}")
  buf.to_string()
}
