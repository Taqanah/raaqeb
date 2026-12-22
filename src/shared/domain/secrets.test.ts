import { describe, expect, test } from "bun:test";
import { keptSecrets, sameOrigin } from "./secrets.ts";

describe("one origin", () => {
  test.each([
    ["https://a.example.test/x", "https://A.example.test:443/y?z#w"],
    ["http://10.0.0.1:8080", "http://10.0.0.1:8080/health"],
    [undefined, undefined],
  ])("%p and %p are the same", (stored, sent) => {
    expect(sameOrigin(stored, sent)).toBe(true);
  });

  test.each([
    ["https://a.example.test/", "http://a.example.test/"],
    ["https://a.example.test/", "https://a.example.test:8443/"],
    ["https://a.example.test/", "https://b.example.test/"],
    ["http://localhost/", "http://127.0.0.1/"],
    ["https://a.example.test/", undefined],
    [undefined, "https://a.example.test/"],
    ["not a URL", "nor this"],
  ])("%p and %p are not", (stored, sent) => {
    expect(sameOrigin(stored, sent)).toBe(false);
  });
});

describe("the secrets a save keeps", () => {
  const stored = {
    proxy: "http://proxy.example.test:3128",
    tokenUrl: "https://id.example.test/token",
    url: "https://a.example.test/",
  };
  const all = { clientSecret: true, proxy: true, target: true };

  test("an unchanged address keeps all, and so does one reached with no proxy any more", () => {
    expect(keptSecrets(stored, stored)).toEqual(all);
    expect(keptSecrets(stored, { ...stored, proxy: undefined })).toEqual(all);
  });

  test("a token endpoint that moves loses the client secret alone", () => {
    const tokenUrl = "https://other.example.test/token";
    expect(keptSecrets(stored, { ...stored, tokenUrl })).toEqual({
      ...all,
      clientSecret: false,
    });
  });

  test("a URL that moves keeps the proxy's sign-in, and a proxy that moves keeps nothing", () => {
    const url = "https://other.example.test/";
    expect(keptSecrets(stored, { ...stored, url })).toEqual({
      clientSecret: false,
      proxy: true,
      target: false,
    });
    const proxy = "http://other.example.test:3128";
    expect(keptSecrets(stored, { ...stored, proxy })).toEqual({
      clientSecret: false,
      proxy: false,
      target: false,
    });
  });
});
