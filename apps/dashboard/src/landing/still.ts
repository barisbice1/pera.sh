// The sea before it moves: a still picture of the very first frame, so that nobody looks at an
// empty page while the scene is being made. Where the scene cannot run at all, it stays.
import openDay from "@/assets/sea/open-day.webp";
import openNight from "@/assets/sea/open-night.webp";
import tallDay from "@/assets/sea/tall-day.webp";
import tallNight from "@/assets/sea/tall-night.webp";
import wideDay from "@/assets/sea/wide-day.webp";
import wideNight from "@/assets/sea/wide-night.webp";

/**
 * The camera shows the same height on every screen from 3:2 up, and the same again on phones, so there the
 * picture can carry the words exactly where the scene will put them. In between it shows only the water.
 */
export function still(night: boolean, words: boolean): string {
  const shape = window.innerWidth / window.innerHeight;
  if (words && shape >= 1.5) return night ? wideNight : wideDay;
  if (words && shape <= 0.6) return night ? tallNight : tallDay;
  return night ? openNight : openDay;
}
