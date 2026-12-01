export function Placeholder(props: { icon: string; title: string; milestone: string; text: string }) {
  return (
    <section className="card card-glow placeholder cta">
      <div className="big">{props.icon}</div>
      <h1>{props.title}</h1>
      <p className="muted">{props.text}</p>
      <span className="nav-tag">🚧 Kommt in Meilenstein {props.milestone}</span>
    </section>
  );
}
