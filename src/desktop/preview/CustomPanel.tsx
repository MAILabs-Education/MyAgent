import type { ReactNode } from "react";
import { layoutComponents, type LayoutCustomPanel, type LayoutWidget } from "../../shared/desktop.js";

export function CustomPanel({ panel, renderLeaf }: { panel: LayoutCustomPanel; renderLeaf(widget: LayoutWidget): ReactNode }) {
  const nodes = new Map(panel.nodes.map(node => [node.id, node]));

  function render(id: string): ReactNode {
    const widget = nodes.get(id);
    if (!widget) return null;
    nodes.delete(id);
    if (widget.kind === "row" || widget.kind === "column") {
      return <div className="layout-widget-group" data-widget-kind={widget.kind} key={id}>{widget.children.map(render)}</div>;
    }
    const component = layoutComponents[widget.kind];
    if (!component) return null;
    const label = widget.kind === "sources" && widget.sourceFilter !== "all"
      ? widget.sourceFilter === "web" ? "Веб-источники" : "Источники из документов"
      : component.title;
    return <section className="layout-widget" data-widget-kind={widget.kind} key={id}
      data-source-filter={widget.kind === "sources" ? widget.sourceFilter : undefined} aria-label={label}>
      <h3 className="layout-widget-heading mono"><span aria-hidden="true">{component.mark}</span>{label}</h3>
      {renderLeaf(widget)}
    </section>;
  }

  return <div className="layout-custom-panel">{render(panel.root)}</div>;
}
