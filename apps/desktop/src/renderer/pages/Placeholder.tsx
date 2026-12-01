export function Placeholder(props: { title: string; milestone: string; text: string }) {
  return (
    <section className="card placeholder">
      <h2>{props.title}</h2>
      <p className="muted">{props.text}</p>
      <span className="nav-tag">Kommt in Meilenstein {props.milestone}</span>
    </section>
  );
}
