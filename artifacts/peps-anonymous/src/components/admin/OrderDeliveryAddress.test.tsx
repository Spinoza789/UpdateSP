import { test } from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import OrderDeliveryAddress, { addressParts, deliveryAddressText } from "./OrderDeliveryAddress";

const values = {
  name: "Sam Sample",
  address: "Unit 8, Example Park, Thames Road, DARTFORD, DA1 4QX",
  country: "United Kingdom",
  phone: "+440000000000",
  email: "",
};

test("copy-all text has one item per line and skips blanks", () => {
  assert.equal(
    deliveryAddressText(values),
    "Sam Sample\nUnit 8, Example Park, Thames Road, DARTFORD, DA1 4QX\nUnited Kingdom\n+440000000000",
  );
});
test("splits an address into lines, and offers none for a single-line address", () => {
  assert.deepEqual(addressParts(values.address), ["Unit 8", "Example Park", "Thames Road", "DARTFORD", "DA1 4QX"]);
  assert.deepEqual(addressParts("8 Example View\nSelsey\nPO20 0FL"), ["8 Example View", "Selsey", "PO20 0FL"]);
  assert.deepEqual(addressParts("Locker 12"), []);
});
test("renders a copy button per filled field plus copy all, and marks a missing email", () => {
  const html = renderToStaticMarkup(<OrderDeliveryAddress {...values} onChange={() => {}} onSave={() => {}} />);
  for (const title of ["Copy name", "Copy address", "Copy country", "Copy phone"]) assert.ok(html.includes(`title="${title}"`), title);
  assert.ok(!html.includes('title="Copy email"'));
  assert.ok(html.includes("Email") && html.includes("Not provided"));
  assert.ok(html.includes("Copy all"));
  assert.equal((html.match(/title="Copy this line"/g) ?? []).length, 5);
});
test("shows an empty state instead of copy buttons when nothing is recorded", () => {
  const html = renderToStaticMarkup(
    <OrderDeliveryAddress name="" address="" country="" phone="" email="" onChange={() => {}} onSave={() => {}} />,
  );
  assert.ok(html.includes("No delivery address yet."));
  assert.ok(!html.includes("Copy all"));
});
test("is wired into the admin order detail", () => {
  const page = readFileSync(new URL("../../pages/Admin.tsx", import.meta.url), "utf8");
  assert.ok(page.includes("<OrderDeliveryAddress"));
});
test("phone and email are copyable rows when the order has them", () => {
  const html = renderToStaticMarkup(
    <OrderDeliveryAddress {...values} email="sam@example.com" onChange={() => {}} onSave={() => {}} />,
  );
  assert.ok(html.includes('title="Copy phone"') && html.includes("+440000000000"));
  assert.ok(html.includes('title="Copy email"') && html.includes("sam@example.com"));
  assert.ok(!html.includes("Not provided"));
});
