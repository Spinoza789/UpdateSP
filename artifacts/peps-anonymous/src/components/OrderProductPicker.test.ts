import { describe, expect, it } from "vitest";
import { filterPickerProducts, parseCustomPrice, sortPickerProducts } from "./OrderProductPicker";

const products = [
  { id: "1", name: "Tirzepatide 20mg", price: 80 }, { id: "2", name: "BPC 5mg / TB4 5mg Blend", price: 80 },
  { id: "3", name: "Tirzepatide 5mg", price: 40 }, { id: "4", name: "AHK-CU 100mg", price: 60 },
  { id: "5", name: "bam-15 50mg", price: 300 }, { id: "6", name: "Tirzepatide", mgSize: "15mg", price: 70 },
];

describe("order product picker", () => {
  it("lists products alphabetically, ignoring case and ordering sizes numerically", () => {
    expect(sortPickerProducts(products).map(product => product.id)).toEqual(["4", "5", "2", "6", "3", "1"]);
  });

  it("matches every typed word anywhere in the name or size", () => {
    expect(filterPickerProducts(products, "tirz 20").map(p => p.id)).toEqual(["1"]);
    expect(filterPickerProducts(products, "15MG").map(p => p.id)).toEqual(["6"]);
    expect(filterPickerProducts(products, "blend bpc").map(p => p.id)).toEqual(["2"]);
    expect(filterPickerProducts(products, "  ")).toHaveLength(products.length);
    expect(filterPickerProducts(products, "semaglutide")).toEqual([]);
  });

  it.each([["25", 25], ["25.5", 25.5], ["0", 0], [" 12.34 ", 12.34]])("accepts the custom price %j", (text, value) => {
    expect(parseCustomPrice(text)).toBe(value);
  });
  it.each(["", "abc", "-5", "1.234", "1e3", "10,50", "100001"])("rejects the custom price %j", text => {
    expect(parseCustomPrice(text)).toBeNull();
  });
});
