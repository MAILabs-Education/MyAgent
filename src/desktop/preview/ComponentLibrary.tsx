import { layoutComponents, type LayoutComponentKind } from "../../shared/desktop.js";

const components = Object.keys(layoutComponents) as LayoutComponentKind[];

export function ComponentLibrary({ busy, leftNavigation, onPreview }: { busy: boolean; leftNavigation: boolean; onPreview(kind: LayoutComponentKind): void }) {
  const action = leftNavigation ? "Добавить" : "Добавить справа";
  return (
    <div className="component-library">
      <p className="component-library-help">Чтобы собрать свою панель из нескольких компонентов, используйте <code>/layout</code>.</p>
      <ul className="component-library-grid" aria-label="Доступные компоненты">
        {components.map(kind => {
          const { title, mark, description } = layoutComponents[kind];
          return <li className="component-library-item" key={kind}>
            <h3><span className="literal mono" aria-hidden="true">{mark}</span>{title}</h3>
            <p>{description}</p>
            <button type="button" className="text-button" aria-label={`${action}: ${title}`} disabled={busy}
              onClick={() => onPreview(kind)}>{action} <span className="literal mono" aria-hidden="true">[+]</span></button>
          </li>;
        })}
      </ul>
    </div>
  );
}
