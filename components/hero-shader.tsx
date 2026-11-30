import { cobaltFrostDark, cobaltFrostLight } from "@/lib/cobalt-frost";
import { cn } from "@/lib/utils";

type HeroShaderProps = {
  className?: string;
};

/**
 * Soft cobalt frost hero — CSS orbs only (server-rendered).
 *
 * The WebGPU mesh previously faded in over this first-paint atmosphere.
 * On tab hide/show (and some route remounts) the GPU canvas can blank
 * briefly, flashing between CSS frost and the mesh final frame. Jerry
 * prefers the first-frame CSS look, so the mesh stays unmounted; theme
 * light↔dark still crossfades via opacity on the orb layers (~400ms).
 */
export function HeroShader({ className }: HeroShaderProps) {
  return (
    <div className={cn("absolute inset-0 overflow-hidden", className)} aria-hidden>
      {/* First paint / stable frame: theme-correct CSS atmosphere (no WebGPU). */}
      <div className="absolute inset-0 bg-[#e8eef8] transition-colors duration-400 motion-reduce:transition-none dark:bg-[#070b16]" />
      {/* Opacity crossfade (not display swap) so light↔dark frost orbs ease with the theme flip. */}
      <div className="absolute inset-0 opacity-100 transition-opacity duration-400 motion-reduce:transition-none dark:opacity-0">
        {cobaltFrostLight.orbs.map((orb) => (
          <div key={`light-${orb.className}`} className={orb.className} />
        ))}
      </div>
      <div className="absolute inset-0 opacity-0 transition-opacity duration-400 motion-reduce:transition-none dark:opacity-100">
        {cobaltFrostDark.orbs.map((orb) => (
          <div key={`dark-${orb.className}`} className={orb.className} />
        ))}
      </div>

      <div
        className="pointer-events-none absolute inset-0 opacity-30 transition-opacity duration-400 motion-reduce:transition-none dark:opacity-25"
        style={{
          backgroundImage: `linear-gradient(to right, var(--hero-grid-line) 1px, transparent 1px), linear-gradient(to bottom, var(--hero-grid-line) 1px, transparent 1px)`,
          backgroundSize: "56px 56px",
          maskImage: "linear-gradient(to bottom, transparent 18%, rgba(0,0,0,0.3) 55%, rgba(0,0,0,0.8) 100%)",
          WebkitMaskImage:
            "linear-gradient(to bottom, transparent 18%, rgba(0,0,0,0.3) 55%, rgba(0,0,0,0.8) 100%)",
        }}
      />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-28 bg-gradient-to-b from-transparent to-background" />
    </div>
  );
}
