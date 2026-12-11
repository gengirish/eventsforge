import { describe, expect, it } from "vitest";
import { jsonLdScript, organizerJsonLd, siteJsonLd } from "@/components/public/jsonld";

const SITE = "https://www.eventsforge.app";
const URL = `${SITE}/o/acme`;
const bare = { name: "Acme", about: null, logoUrl: null, website: null };

describe("siteJsonLd", () => {
  type Node = Record<string, unknown> & { logo: { url: string } };
  const data = siteJsonLd(`${SITE}/`);
  const graph = data["@graph"] as Node[];
  const org = graph.find((n) => n["@type"] === "Organization")!;
  const web = graph.find((n) => n["@type"] === "WebSite")!;

  it("has an Organization and a WebSite linked by id", () => {
    expect(data["@context"]).toBe("https://schema.org");
    expect(org["@id"]).toBe(`${SITE}/#organization`);
    expect(web["@id"]).toBe(`${SITE}/#website`);
    expect(web.publisher).toEqual({ "@id": org["@id"] });
  });
  it("uses an absolute logo", () => {
    expect(org.logo.url).toBe(`${SITE}/icons/icon-512.png`);
  });
  it("invents nothing", () => {
    expect(web.potentialAction).toBeUndefined();
    expect(org.sameAs).toBeUndefined();
    expect(org.address).toBeUndefined();
  });
});

describe("organizerJsonLd", () => {
  it("omits optional fields when absent", () => {
    const o = organizerJsonLd(bare, URL);
    expect(o["@id"]).toBe(`${URL}#organization`);
    expect(o.url).toBe(URL);
    for (const k of ["description", "logo", "sameAs"]) expect(k in o).toBe(false);
  });
  it("emits sameAs only with a website, and never verified/brand", () => {
    const o = organizerJsonLd({ ...bare, website: "https://acme.test" }, URL);
    expect(o.sameAs).toEqual(["https://acme.test"]);
    expect("verified" in o).toBe(false);
  });
  it("flattens markdown in about", () => {
    const o = organizerJsonLd({ ...bare, about: "## Hi\n\n**We** run\n events" }, URL);
    expect(o.description).toBe("Hi We run events");
  });
  it("is injection-safe through jsonLdScript", () => {
    const name = "</script><img src=x onerror=alert(1)>";
    const out = jsonLdScript(organizerJsonLd({ ...bare, name }, URL));
    expect(out).not.toContain("<");
    expect(JSON.parse(out).name).toBe(name);
  });
});
