/** The robot of the app icon in ink, so that it stands on any background. Its lamp is lit. */
export function T3AppIcon(props: { readonly className?: string }) {
  return (
    <svg
      aria-hidden
      className={props.className}
      fill="none"
      stroke="currentColor"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="8"
      viewBox="8 4 112 112"
    >
      <path d="M64 27v11M25 60H14v22h11M103 60h11v22h-11m-58-24 13 12-13 12" />
      <rect height="66" rx="17" width="78" x="25" y="38" />
      <circle className="fill-success" cx="64" cy="18" r="8.5" />
      <path className="stroke-success" d="M68 83h15" />
    </svg>
  );
}
