import ReactMarkdown from "react-markdown";
import type { ChatMessage, Source } from "../../shared/contracts.js";

function annotate(text: string, sources: Source[]) {
  const web = sources.filter(item => item.type === "web").sort((a, b) => b.end - a.end);
  let result = text;
  for (const [index, item] of web.entries()) {
    const end = item.end > 0 && item.end <= text.length ? item.end : text.length;
    const lineStart = text.lastIndexOf("\n", end - 1) + 1;
    const lineEnd = text.indexOf("\n", end);
    const line = text.slice(lineStart, lineEnd < 0 ? text.length : lineEnd);
    const bracket = [...line.matchAll(/\[[^\]]+\]\([^\n]*?\)/g)].find(match =>
      lineStart + match.index < end && lineStart + match.index + match[0].length > end);
    const anchor = bracket ? lineStart + bracket.index + bracket[0].length : end;
    result = result.slice(0, anchor) + ` [${web.length - index}](#orbit-web-${index})` + result.slice(anchor);
  }
  for (const item of sources) {
    if (item.type !== "document") continue;
    const id = item.id.replace(/[^\w-]/g, "");
    if (item.id === id) result = result.replaceAll(`[${id}]`, `[${id}](#orbit-doc-${id})`);
  }
  return { text: result, web };
}

export function Transcript({ message, inspect }: {
  message: Pick<ChatMessage, "role" | "text" | "sources">;
  inspect(source: Source): void;
}) {
  if (message.role === "user") return <p className="raw-prompt">{message.text}</p>;
  const rendered = annotate(message.text, message.sources);
  return (
    <div className="markdown">
      <ReactMarkdown components={{
        a: ({ href, children }) => {
          const web = href?.startsWith("#orbit-web-") ? rendered.web[Number(href.slice(11))] : undefined;
          const doc = href?.startsWith("#orbit-doc-") ? message.sources.find(item => item.id === href.slice(11) && item.type === "document") : undefined;
          const source = web ?? doc;
          return source
            ? <button className="citation" type="button" onClick={() => inspect(source)}>{children}</button>
            : <span>{children}</span>;
        },
        img: ({ alt }) => <>{alt ?? ""}</>,
      }}>{rendered.text}</ReactMarkdown>
    </div>
  );
}
