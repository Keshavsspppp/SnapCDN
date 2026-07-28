/**
 * A number is the chart. Used where a one-bar bar chart or a two-slice pie
 * would otherwise appear.
 *
 * Values use proportional figures deliberately — tabular-nums makes a large
 * standalone number look loosely spaced.
 */
export default function StatTile({ label, value, unit, sub, tone = 'default', children }) {
  return (
    <div className="tile">
      <div className="tile__label">{label}</div>
      <div className={`tile__value tile__value--${tone}`}>
        {value}
        {unit ? <span className="tile__unit">{unit}</span> : null}
      </div>
      {sub ? <div className="tile__sub">{sub}</div> : null}
      {children}
    </div>
  );
}
