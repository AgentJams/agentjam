import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { stackFingerprint } from "../src/fingerprint/utils.js";
import { STACK_TRACE } from "./evidence.js";

const OBS = fileURLToPath(new URL("../template/obs/obs.py", import.meta.url));

const hasPython = spawnSync("python3", ["--version"]).status === 0;

const NEXT_RELEASE = [
  "TypeError: Cannot read properties of undefined (reading 'couponCode')",
  "    at applyCoupon (/app/releases/20261119101500/src/checkout/coupons.js:57:9)",
  "    at async handleCheckout (/app/releases/20261119101500/src/checkout/handler.js:91:5)",
  "    at Layer.handle (/app/node_modules/express/lib/router/layer.js:95:5)",
].join("\n");

const OTHER_BUG = [
  "TypeError: Cannot read properties of undefined (reading 'couponCode')",
  "    at validateCart (/app/releases/20261118051800/src/checkout/cart.js:12:3)",
  "    at async handleCheckout (/app/releases/20261118051800/src/checkout/handler.js:88:5)",
].join("\n");

const EMAILED = [
  "Subject: Checkout is broken",
  "Date: Wed, 18 Nov 2026 05:30:00 +0000",
  "",
  "Hi, the checkout page fails for me. The console says:",
  STACK_TRACE,
  "",
  "Thanks,",
  "Dana",
].join("\n");

const PYTHON_TRACE = [
  "Traceback (most recent call last):",
  '  File "/srv/app/checkout/views.py", line 88, in checkout',
  "    total = apply_coupon(cart)",
  '  File "/srv/app/checkout/coupons.py", line 42, in apply_coupon',
  '    return cart["total"] - cart["coupon"]["amount"]',
  "KeyError: 'coupon'",
].join("\n");

const JAVA_TRACE = [
  'Exception in thread "main" java.lang.NullPointerException: coupon is null',
  "    at com.acme.checkout.Coupons.apply(Coupons.java:42)",
  "    at com.acme.checkout.Handler.handle(Handler.java:88)",
  "    at java.base/java.lang.Thread.run(Thread.java:1583)",
].join("\n");

const DOTNET_TRACE = [
  "Unhandled exception. System.NullReferenceException: Object reference not set to an instance of an object.",
  "   at Acme.Checkout.Coupons.Apply(Cart cart) in /src/Checkout/Coupons.cs:line 42",
  "   at Acme.Checkout.Handler.Handle(Request request) in /src/Checkout/Handler.cs:line 88",
].join("\n");

const TRACES = {
  node: STACK_TRACE,
  "node, next release": NEXT_RELEASE,
  "node, another bug": OTHER_BUG,
  "node, in an email": EMAILED,
  python: PYTHON_TRACE,
  java: JAVA_TRACE,
  dotnet: DOTNET_TRACE,
};

const obsFingerprint = (text: string) =>
  JSON.parse(
    execFileSync("python3", [OBS, "fingerprint", "--json"], {
      input: text,
      encoding: "utf8",
      env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
    }),
  ) as { fingerprint: string; kind: string; type: string; frames: string[] };

describe("stackFingerprint", () => {
  it("hashes the error's type and its own frames, nearest the throw first", () => {
    expect(stackFingerprint(STACK_TRACE)).toEqual({
      fingerprint: "65d3d5ed8f6b66d1",
      type: "TypeError",
      frames: ["applyCoupon (coupons.js)", "handleCheckout (handler.js)"],
    });

    expect(stackFingerprint(PYTHON_TRACE)).toMatchObject({
      type: "KeyError",
      frames: ["apply_coupon (coupons.py)", "checkout (views.py)"],
    });

    expect(stackFingerprint(JAVA_TRACE)).toMatchObject({
      type: "java.lang.NullPointerException",
      frames: [
        "com.acme.checkout.Coupons.apply (Coupons.java)",
        "com.acme.checkout.Handler.handle (Handler.java)",
      ],
    });

    expect(stackFingerprint(DOTNET_TRACE)?.type).toBe(
      "System.NullReferenceException",
    );
  });

  it("gives one bug one hash across releases and reports, and another bug another", () => {
    const { fingerprint } = stackFingerprint(STACK_TRACE)!;

    expect(stackFingerprint(NEXT_RELEASE)?.fingerprint).toBe(fingerprint);
    expect(stackFingerprint(EMAILED)?.fingerprint).toBe(fingerprint);
    expect(stackFingerprint(OTHER_BUG)?.fingerprint).not.toBe(fingerprint);
  });

  it("gives no hash to a text without a stack frame", () => {
    expect(stackFingerprint(undefined)).toBeUndefined();
    expect(stackFingerprint("")).toBeUndefined();

    expect(
      stackFingerprint("The checkout page shows a blank screen at 05:21."),
    ).toBeUndefined();
  });

  it.skipIf(!hasPython).each(Object.entries(TRACES))(
    "matches obs fingerprint for a %s trace",
    (_name, trace) => {
      const { kind, ...fromObs } = obsFingerprint(trace);

      expect(kind).toBe("stack");
      expect(stackFingerprint(trace)).toEqual(fromObs);
    },
  );
});
