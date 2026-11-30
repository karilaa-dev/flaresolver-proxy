import { describe, expect, test } from "bun:test";
import { floatToGoString, pyFloatRepr, pyHostname, pyInt, pyRepr, pyStr, pyTruthy, pyTypeName } from "../src/python";

describe("Python semantics used by strict compatibility", () => {
  test("int() of JSON values", () => {
    expect(pyInt(150.9)).toBe(150);
    expect(pyInt(-0.5)).toBe(-0);
    expect(pyInt(true)).toBe(1);
    expect(pyInt(false)).toBe(0);
    expect(pyInt(" 42 ")).toBe(42);
    expect(pyInt("+7")).toBe(7);
    expect(pyInt("1_000")).toBe(1000);
    expect(() => pyInt("x")).toThrow("invalid literal for int() with base 10: 'x'");
    expect(() => pyInt("150.9")).toThrow("invalid literal for int() with base 10: '150.9'");
    expect(() => pyInt("1__0")).toThrow("invalid literal");
    expect(() => pyInt("it's")).toThrow(`invalid literal for int() with base 10: "it's"`);
    expect(() => pyInt([1])).toThrow("not 'list'");
    expect(() => pyInt({})).toThrow("not 'dict'");
    expect(() => pyInt(Infinity)).toThrow("cannot convert float infinity to integer");
  });

  test("truthiness and type names", () => {
    for (const falsy of [undefined, null, false, 0, "", [], {}]) expect(pyTruthy(falsy)).toBe(false);
    for (const truthy of [true, 1, -1, 0.1, "false", "0", [0], { a: 0 }]) expect(pyTruthy(truthy)).toBe(true);
    expect([null, true, 1, 1.5, "s", [], {}].map(pyTypeName)).toEqual(["NoneType", "bool", "int", "float", "str", "list", "dict"]);
  });

  test("str() and repr()", () => {
    expect(pyRepr("/this path")).toBe("'/this path'");
    expect(pyRepr("it's")).toBe(`"it's"`);
    expect(pyRepr(`a'b"c`)).toBe(`'a\\'b"c'`);
    expect(pyRepr("tab\there\n\x01é")).toBe("'tab\\there\\n\\x01é'");
    expect(pyRepr("​")).toBe("'\\u200b'");
    expect(pyStr(true)).toBe("True");
    expect(pyStr(null)).toBe("None");
    expect(pyStr(5)).toBe("5");
    expect(pyStr(1.5)).toBe("1.5");
    expect(pyStr(["a", 1, null])).toBe("['a', 1, None]");
    expect(pyStr({ k: "v", n: false })).toBe("{'k': 'v', 'n': False}");
  });

  test("float repr and prometheus_client's floatToGoString", () => {
    expect([0, 1, 0.15, 0.001, 60, 1e-5, 1e16, 1.5e20, -2.5, 1e15].map(pyFloatRepr))
      .toEqual(["0.0", "1.0", "0.15", "0.001", "60.0", "1e-05", "1e+16", "1.5e+20", "-2.5", "1000000000000000.0"]);
    expect(floatToGoString(1)).toBe("1.0");
    expect(floatToGoString(4.568)).toBe("4.568");
    expect(floatToGoString(1.4500000000000002)).toBe("1.4500000000000002");
    expect(floatToGoString(580640768)).toBe("5.80640768e+08");
    expect(floatToGoString(49442816)).toBe("4.9442816e+07");
    expect(floatToGoString(1796005214.4989977)).toBe("1.7960052144989977e+09");
    expect(floatToGoString(1796005189.11)).toBe("1.79600518911e+09");
    expect(floatToGoString(1000000)).toBe("1e+06");
    expect(floatToGoString(999999)).toBe("999999.0");
    expect(floatToGoString(Infinity)).toBe("+Inf");
  });

  test("urllib hostname", () => {
    expect(pyHostname("http://Example.COM:8080/a")).toBe("example.com");
    expect(pyHostname("https://user:pw@host.test/")).toBe("host.test");
    expect(pyHostname("http://[::1]:8191/")).toBe("::1");
    expect(pyHostname("bad_url")).toBeUndefined();
    expect(pyHostname("data:text/html,x")).toBeUndefined();
    expect(pyHostname("chrome-error://chromewebdata/")).toBe("chromewebdata");
    expect(pyHostname("//host/path")).toBe("host");
    expect(pyHostname("http:///nohost")).toBeUndefined();
  });
});
