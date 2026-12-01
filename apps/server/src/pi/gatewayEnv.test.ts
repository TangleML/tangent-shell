import assert from "node:assert/strict";
import { test } from "node:test";

import { warnOnHalfConfiguredGateway } from "./gatewayEnv.ts";

function warningsFor(env: Record<string, string>): string[] {
  const warnings: string[] = [];
  warnOnHalfConfiguredGateway(env, (message) => warnings.push(message));
  return warnings;
}

test("stays quiet when the gateway is fully configured or not configured", () => {
  assert.deepEqual(warningsFor({}), []);
  assert.deepEqual(warningsFor({ OPENAI_API_KEY: "sk-direct" }), []);
  assert.deepEqual(
    warningsFor({
      PI_PROXY_URL: "https://gateway.example.com",
      PI_PROXY_API_KEY: "gateway-key",
    }),
    [],
  );
});

test("names the missing key when only the gateway URL is set", () => {
  const warnings = warningsFor({ PI_PROXY_URL: "https://gateway.example.com" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /PI_PROXY_URL is set but PI_PROXY_API_KEY is not/);
  assert.match(warnings[0], /call each provider directly/);
});

test("names the missing URL when only the gateway key is set", () => {
  const warnings = warningsFor({ PI_PROXY_API_KEY: "gateway-key" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /PI_PROXY_API_KEY is set but PI_PROXY_URL is not/);
  assert.match(warnings[0], /call each provider directly/);
});

test("treats an empty value as unset", () => {
  const warnings = warningsFor({
    PI_PROXY_URL: "https://gateway.example.com",
    PI_PROXY_API_KEY: "",
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /PI_PROXY_API_KEY is not/);
});

test("with a model catalog, warns only when the gateway key is missing", () => {
  const catalogs: Record<string, string>[] = [
    { TANGENT_MODEL_CATALOG_FILE: "/etc/tangent/models.json" },
    { TANGENT_MODEL_CATALOG_URL: "https://tangle.example.com/api/models" },
  ];
  for (const catalog of catalogs) {
    const warnings = warningsFor({
      ...catalog,
      PI_PROXY_URL: "https://gateway.example.com",
    });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /requests will carry no API key/);
    assert.doesNotMatch(warnings[0], /directly/);
    assert.deepEqual(
      warningsFor({ ...catalog, PI_PROXY_API_KEY: "gateway-key" }),
      [],
    );
  }
});
