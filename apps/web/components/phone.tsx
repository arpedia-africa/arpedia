/** A realistic Android phone: metal rim, black bezel, punch-hole camera, side keys and glass glare. */
export function Phone({ className = '', children }: { className?: string; children: React.ReactNode }) {
  return (
    <div className={`phone ${className}`.trim()}>
      <div className="phone__screen">{children}</div>
      <span className="phone__cam" aria-hidden />
    </div>
  );
}
