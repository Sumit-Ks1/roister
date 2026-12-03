import { describe, expect, it } from "vitest";
import { dbUrl, needsSsl } from "../src/db/pool.js";

const neon =
  "postgresql://u:p@ep-x-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=require&channel_binding=require";

describe("database URL TLS handling", () => {
  it("verifies the certificate for Neon and keeps other parameters", () => {
    const u = new URL(dbUrl(neon, undefined));
    expect(u.searchParams.get("sslmode")).toBe("verify-full");
    expect(u.searchParams.get("channel_binding")).toBe("require");
    expect(u.password).toBe("p");
  });

  it("turns TLS on for Neon even without sslmode in the URL", () => {
    expect(needsSsl("postgresql://u:p@ep-x.neon.tech/db", undefined)).toBe(true);
    expect(new URL(dbUrl("postgresql://u:p@ep-x.neon.tech/db", undefined)).searchParams.get("sslmode")).toBe(
      "verify-full",
    );
  });

  it("leaves local URLs without TLS and honours DB_SSL", () => {
    const local = "postgres://roister:roister@localhost:5433/roister";
    expect(dbUrl(local, undefined)).toBe(local);
    expect(new URL(dbUrl(local, true)).searchParams.get("sslmode")).toBe("verify-full");
    expect(new URL(dbUrl(neon, false)).searchParams.has("sslmode")).toBe(false);
  });
});
