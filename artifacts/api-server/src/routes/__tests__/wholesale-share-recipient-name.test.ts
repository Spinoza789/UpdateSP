import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const routeSource = readFileSync(new URL("../wholesale-shares.ts", import.meta.url), "utf8");

describe("shared order parcel recipient name", () => {
  it("never seeds the parcel name straight from the username", () => {
    expect(routeSource).not.toContain("return { name: username,");
    expect(routeSource).toContain("name: await deliveryRecipientName(username, share)");
  });

  it("prefers the organiser's full name, then the customer record, then the username", () => {
    const start = routeSource.indexOf("async function deliveryRecipientName(");
    const body = routeSource.slice(start, routeSource.indexOf("\n}\n", start));
    const organiser = body.indexOf("share.organiserFullName");
    const customer = body.indexOf("customersTable.fullName");
    const fallback = body.indexOf("|| username");
    expect(organiser).toBeGreaterThan(-1);
    expect(customer).toBeGreaterThan(organiser);
    expect(fallback).toBeGreaterThan(customer);
  });

  it("passes the share to both places that seed a recipient address", () => {
    expect(routeSource).toContain("deliveryAddressFor(deliveryMember.username, share)");
    expect(routeSource).toContain("deliveryAddressFor(replacementMember.username, share)");
  });

  it("updates the parcel name when the organiser edits their full name", () => {
    expect(routeSource).toContain("organiserIsRecipientByDefaultName(share)");
    expect(routeSource).toContain("? { shippingName: organiserFullName } : {}");
  });
});
