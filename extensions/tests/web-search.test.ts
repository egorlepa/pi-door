import { describe, expect, test } from "bun:test";
import { isPrivateOrLoopbackHost } from "../web-search.ts";

describe("isPrivateOrLoopbackHost", () => {
  test("allows public domains starting with fc/fd", () => {
    expect(isPrivateOrLoopbackHost("fd.io")).toBe(false);
    expect(isPrivateOrLoopbackHost("fdocs.dev")).toBe(false);
    expect(isPrivateOrLoopbackHost("fcp.example")).toBe(false);
    expect(isPrivateOrLoopbackHost("example.com")).toBe(false);
    expect(isPrivateOrLoopbackHost("2001:4860:4860::8888")).toBe(false);
  });

  test("blocks IPv6 ULA, loopback, link-local, and mapped addresses", () => {
    expect(isPrivateOrLoopbackHost("fd00::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("[fd00::1]")).toBe(true);
    expect(isPrivateOrLoopbackHost("fc00::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("fe80::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("::1")).toBe(true);
    expect(isPrivateOrLoopbackHost("::")).toBe(true);
    expect(isPrivateOrLoopbackHost("::ffff:127.0.0.1")).toBe(true);
  });

  test("blocks localhost with trailing dots and private IPv4 ranges", () => {
    expect(isPrivateOrLoopbackHost("localhost")).toBe(true);
    expect(isPrivateOrLoopbackHost("localhost.")).toBe(true);
    expect(isPrivateOrLoopbackHost("sub.localhost.")).toBe(true);
    expect(isPrivateOrLoopbackHost("printer.local.")).toBe(true);
    expect(isPrivateOrLoopbackHost("127.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("127.0.0.1.")).toBe(true);
    expect(isPrivateOrLoopbackHost("10.0.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("172.16.0.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("192.168.1.1")).toBe(true);
    expect(isPrivateOrLoopbackHost("169.254.169.254")).toBe(true);
    expect(isPrivateOrLoopbackHost("100.64.0.1")).toBe(true);
  });
});
