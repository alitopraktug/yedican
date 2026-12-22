const PATHS = {
  check: "M3.5 8.5l3 3 6-7",
  cross: "M4 4l8 8M12 4l-8 8",
  dash: "M4 8h8",
  dots: "M3.5 8h.01M8 8h.01M12.5 8h.01",
  hand: "M5.5 3.5v9M10.5 3.5v9",
  work: "M8 2.5a5.5 5.5 0 1 1-5.5 5.5",
  retry: "M12.5 8a4.5 4.5 0 1 1-1.4-3.2M12.5 2.5v3h-3",
  lost: "M9 2L4.5 8.5h3L7 14l4.5-6.5h-3z",
  play: "M5 3.5l7 4.5-7 4.5z",
  back: "M9.5 3.5L5 8l4.5 4.5",
  forward: "M6.5 3.5L11 8l-4.5 4.5",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3.2l2 1.3",
};
export type IconName = keyof typeof PATHS;

export function Icon({ name, spin = false }: { name: IconName; spin?: boolean }) {
  return (
    <svg className={spin ? "icon spin" : "icon"} viewBox="0 0 16 16" aria-hidden="true">
      <path d={PATHS[name]} />
    </svg>
  );
}
