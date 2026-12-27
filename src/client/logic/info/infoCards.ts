export interface InfoCard {
  path: string;
  page: InfoCardPage;
  title: string;
  body: string;
}

export type InfoCardPage = "info" | "release";

// SAFETY: Vite's eager raw glob returns each matched Markdown module as its source string.
const rawInfoCards = import.meta.glob("../../../../info_cards/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
}) as Record<string, string>;

export const infoCards: InfoCard[] = Object.entries(rawInfoCards)
  .map(([path, raw]) => parseInfoCard(path, raw))
  .toSorted((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true }));

function parseInfoCard(path: string, raw: string): InfoCard {
  const [headerBlock = "", ...bodyParts] = raw.replaceAll("\r\n", "\n").split(/\n\s*\n/u);
  const headers = new Map<string, string>();
  for (const line of headerBlock.split("\n")) {
    const match = /^(TITLE|PAGE):\s*(.*)$/u.exec(line.trim());
    if (match) headers.set(match[1], match[2].trim());
  }

  return {
    path,
    page: parsePage(headers.get("PAGE")),
    title: headers.get("TITLE") || "Untitled",
    body: unquoteBody(bodyParts.join("\n\n").trim()),
  };
}

function parsePage(value: string | undefined): InfoCardPage {
  return value === "info" ? "info" : "release";
}

function unquoteBody(body: string): string {
  if (body.startsWith('"') && body.endsWith('"') && body.length >= 2) {
    return body.slice(1, -1).trim();
  }
  return body;
}
