///|
test "init_pool is idempotent and resets on count change" {
  @core.reset_pool()
  @core.init_pool(3)
  assert_eq(@core.pick_key(1000.0), 0)
  let _ = @core.on_upstream_response(0, 401, 0.0, 1000.0)
  // Calling init_pool with same count preserves cursor and cooldown
  @core.init_pool(3)
  assert_eq(@core.pick_key(2000.0), 1)
  assert_eq(@core.pick_key(2000.0), 2)
  // Key 0 is still in cooldown so cursor wraps back to 1
  assert_eq(@core.pick_key(2000.0), 1)
  // Calling init_pool with different count resets pool
  @core.init_pool(2)
  assert_eq(@core.pick_key(2000.0), 0)
  assert_eq(@core.pick_key(2000.0), 1)
}

///|
test "max_attempts_for and max_upstream_error_attempts" {
  @core.reset_pool()
  assert_eq(@core.max_attempts_for(5), 0)
  @core.init_pool(3)
  assert_eq(@core.max_attempts_for(5), 3)
  assert_eq(@core.max_attempts_for(2), 2)
  assert_eq(@core.max_attempts_for(0), 3)
  @core.init_pool(8)
  assert_eq(@core.max_attempts_for(5), 5)
  assert_eq(@core.max_attempts_for(0), 5)
  assert_eq(@core.max_upstream_error_attempts(), 2)
}

///|
test "on_upstream_response cooldowns and pass-through classification" {
  @core.reset_pool()
  @core.init_pool(4)
  // 200, 302, 400, 403, 404, 422 are pass-through (0) and do not cool keys
  assert_eq(@core.on_upstream_response(0, 200, 0.0, 1000.0), 0)
  assert_eq(@core.on_upstream_response(0, 302, 0.0, 1000.0), 0)
  assert_eq(@core.on_upstream_response(0, 400, 0.0, 1000.0), 0)
  assert_eq(@core.on_upstream_response(0, 403, 0.0, 1000.0), 0)
  assert_eq(@core.on_upstream_response(0, 404, 0.0, 1000.0), 0)
  assert_eq(@core.on_upstream_response(0, 422, 0.0, 1000.0), 0)
  assert_eq(@core.next_available_in_ms(1000.0), 0.0)
  // 401 -> 24h cooldown (86,400,000 ms), action 1
  assert_eq(@core.on_upstream_response(0, 401, 0.0, 1000.0), 1)
  // 402 -> 1h cooldown (3,600,000 ms), action 1
  assert_eq(@core.on_upstream_response(1, 402, 0.0, 1000.0), 1)
  // 429 default -> 60s, custom clamped to [1000, 3600000], action 1
  assert_eq(@core.on_upstream_response(2, 429, 0.0, 1000.0), 1)
  assert_eq(@core.on_upstream_response(3, 429, 500.0, 1000.0), 1)
  // All 4 keys cooled; shortest remaining is key 3 clamped to 1000 ms
  assert_eq(@core.pick_key(1000.0), -1)
  assert_eq(@core.next_available_in_ms(1000.0), 1000.0)
  // At 2000.0 key 3 recovers (cursor -> 0)
  assert_eq(@core.pick_key(2000.0), 3)
  // Key 2 recovers at 61000.0 (60s)
  assert_eq(@core.pick_key(60999.0), 3)
  assert_eq(@core.pick_key(61000.0), 2)
  // Key 1 recovers at 3601000.0 (1h)
  assert_eq(@core.pick_key(3_600_999.0), 3)
  assert_eq(@core.pick_key(3_601_000.0), 1)
  // Key 0 recovers at 86401000.0 (24h); cursor is 2 -> picks 2 at 86400999 (cursor -> 3)
  assert_eq(@core.pick_key(86_400_999.0), 2)
  // Next Round-Robin from cursor 3 picks 3 (cursor -> 0), then 0!
  assert_eq(@core.pick_key(86_401_000.0), 3)
  assert_eq(@core.pick_key(86_401_000.0), 0)
}

///|
test "429 retry_after_ms upper clamp and 5xx / network error behavior" {
  @core.reset_pool()
  @core.init_pool(2)
  // Upper clamp to 3_600_000 ms
  assert_eq(@core.on_upstream_response(0, 429, 99_999_999.0, 1000.0), 1)
  // 5xx -> 5000 ms cooldown, action 2
  assert_eq(@core.on_upstream_response(1, 502, 0.0, 1000.0), 2)
  assert_eq(@core.next_available_in_ms(1000.0), 5000.0)
  assert_eq(@core.pick_key(5999.0), -1)
  assert_eq(@core.pick_key(6000.0), 1)
  // Network error -> 5000 ms cooldown, action 2
  assert_eq(@core.on_network_error(1, 6000.0), 2)
  assert_eq(@core.pick_key(10999.0), -1)
  assert_eq(@core.pick_key(11000.0), 1)
}

///|
test "get_pool_status_json reports accurate sanitized state" {
  @core.reset_pool()
  @core.init_pool(2)
  let _ = @core.pick_key(1000.0) // picks 0, cursor becomes 1
  let _ = @core.on_upstream_response(0, 429, 5000.0, 1000.0)
  let _ = @core.on_network_error(1, 1000.0)
  let s1 = @core.get_pool_status_json(2000.0)
  assert_eq(
    s1,
    "{\"total\":2,\"available\":0,\"cursor\":1,\"next_available_in_ms\":4000,\"keys\":[{\"index\":0,\"status\":\"cooldown\",\"remaining_ms\":4000,\"last_error\":429},{\"index\":1,\"status\":\"cooldown\",\"remaining_ms\":4000,\"last_error\":-1}]}",
  )
  let s2 = @core.get_pool_status_json(6000.0)
  assert_eq(
    s2,
    "{\"total\":2,\"available\":2,\"cursor\":1,\"next_available_in_ms\":0,\"keys\":[{\"index\":0,\"status\":\"available\",\"remaining_ms\":0,\"last_error\":0},{\"index\":1,\"status\":\"available\",\"remaining_ms\":0,\"last_error\":0}]}",
  )
}
