///|
/// Constant-time string comparison on UTF-16 code units.
fn constant_time_eq(a : String, b : String) -> Bool {
  let len_a = a.length()
  let len_b = b.length()
  let max_len = if len_a > len_b { len_a } else { len_b }
  let mut diff = len_a ^ len_b
  for i = 0; i < max_len; i = i + 1 {
    let ca = if i < len_a { a[i].to_int() } else { 0 }
    let cb = if i < len_b { b[i].to_int() } else { 0 }
    diff = diff | (ca ^ cb)
  }
  diff == 0
}

///|
/// Reject common path traversal patterns and unsafe characters.
fn has_unsafe_path(pathname : String) -> Bool {
  if pathname.contains("..") ||
    pathname.contains("\\") ||
    pathname.contains("\u{0}") {
    return true
  }
  let lower = pathname.to_lower()
  lower.contains("%2e%2e")
}

///|
/// Normalize query string so non-empty strings always begin with '?'.
fn normalize_search(search : String) -> String {
  if search == "" {
    ""
  } else if search.has_prefix("?") {
    search
  } else {
    "?" + search
  }
}

///|
/// Resolve inbound method, path, query string, and Authorization header into
/// either an upstream OpenRouter URL, "INTERNAL:STATUS", or "ERR:<status>".
pub fn resolve_route(
  method_name : String,
  pathname : String,
  search : String,
  auth_header : String,
  expected_token : String,
) -> String {
  if expected_token == "" {
    return "ERR:500"
  }
  if !constant_time_eq(auth_header, "Bearer " + expected_token) {
    return "ERR:401"
  }
  if has_unsafe_path(pathname) {
    return "ERR:400"
  }
  if pathname == "/_status" {
    if method_name == "GET" {
      return "INTERNAL:STATUS"
    }
    return "ERR:405"
  }
  let normalized_search = normalize_search(search)
  if pathname.has_prefix("/v1/") && pathname.length() > 4 {
    return "https://openrouter.ai/api" + pathname + normalized_search
  }
  if pathname.has_prefix("/api/v1/") && pathname.length() > 8 {
    return "https://openrouter.ai" + pathname + normalized_search
  }
  "ERR:404"
}
