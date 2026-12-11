///|
test "resolve_route fail-closed on empty expected_token" {
  assert_eq(
    @core.resolve_route("GET", "/v1/models", "", "Bearer anything", ""),
    "ERR:500",
  )
  assert_eq(@core.resolve_route("GET", "/_status", "", "", ""), "ERR:500")
}

///|
test "resolve_route rejects missing or wrong bearer token" {
  assert_eq(
    @core.resolve_route("GET", "/v1/models", "", "", "secret-123"),
    "ERR:401",
  )
  assert_eq(
    @core.resolve_route("GET", "/v1/models", "", "Bearer wrong", "secret-123"),
    "ERR:401",
  )
  assert_eq(
    @core.resolve_route(
      "GET",
      "/v1/models",
      "",
      "Basic secret-123",
      "secret-123",
    ),
    "ERR:401",
  )
  assert_eq(
    @core.resolve_route(
      "GET",
      "/v1/models",
      "",
      "Bearer secret-12",
      "secret-123",
    ),
    "ERR:401",
  )
}

///|
test "resolve_route blocks path traversal and unsafe characters" {
  assert_eq(
    @core.resolve_route("GET", "/v1/models/../admin", "", "Bearer tok", "tok"),
    "ERR:400",
  )
  assert_eq(
    @core.resolve_route("GET", "/v1/%2e%2e/secret", "", "Bearer tok", "tok"),
    "ERR:400",
  )
  assert_eq(
    @core.resolve_route("GET", "/v1/%2E%2E/secret", "", "Bearer tok", "tok"),
    "ERR:400",
  )
  assert_eq(
    @core.resolve_route("GET", "/v1/models\\foo", "", "Bearer tok", "tok"),
    "ERR:400",
  )
}

///|
test "resolve_route handles /_status endpoint" {
  assert_eq(
    @core.resolve_route("GET", "/_status", "", "Bearer tok", "tok"),
    "INTERNAL:STATUS",
  )
  assert_eq(
    @core.resolve_route("POST", "/_status", "", "Bearer tok", "tok"),
    "ERR:405",
  )
  assert_eq(
    @core.resolve_route("DELETE", "/_status", "", "Bearer tok", "tok"),
    "ERR:405",
  )
}

///|
test "resolve_route maps /v1/* and /api/v1/* preserving query strings" {
  assert_eq(
    @core.resolve_route("GET", "/v1/models", "", "Bearer tok", "tok"),
    "https://openrouter.ai/api/v1/models",
  )
  assert_eq(
    @core.resolve_route(
      "GET",
      "/v1/models",
      "?category=programming&limit=10",
      "Bearer tok",
      "tok",
    ),
    "https://openrouter.ai/api/v1/models?category=programming&limit=10",
  )
  assert_eq(
    @core.resolve_route(
      "GET",
      "/v1/generation",
      "id=gen-123",
      "Bearer tok",
      "tok",
    ),
    "https://openrouter.ai/api/v1/generation?id=gen-123",
  )
  assert_eq(
    @core.resolve_route(
      "POST",
      "/api/v1/chat/completions",
      "?stream=true",
      "Bearer tok",
      "tok",
    ),
    "https://openrouter.ai/api/v1/chat/completions?stream=true",
  )
}

///|
test "resolve_route rejects empty prefixes and unknown routes with 404" {
  assert_eq(
    @core.resolve_route("GET", "/v1/", "", "Bearer tok", "tok"),
    "ERR:404",
  )
  assert_eq(
    @core.resolve_route("GET", "/api/v1/", "", "Bearer tok", "tok"),
    "ERR:404",
  )
  assert_eq(
    @core.resolve_route("GET", "/health", "", "Bearer tok", "tok"),
    "ERR:404",
  )
  assert_eq(
    @core.resolve_route("GET", "/", "", "Bearer tok", "tok"),
    "ERR:404",
  )
}
