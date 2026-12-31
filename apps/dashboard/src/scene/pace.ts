// How much of the picture this machine is asked to draw. The water is by far the dearest part of a
// frame, and also the part that forgives most: it goes first, in steps, until frames come on time.

/** Shares of the full number of pixels, each way: of the water, and of everything else. */
const GRADES: ReadonlyArray<readonly [sea: number, rest: number]> = [
  [1, 1],
  [0.78, 1],
  [0.6, 0.8],
  [0.46, 0.66],
  [0.34, 0.5],
];
const LAST = GRADES.length - 1;
const KEY = "pera:pace";

/** What a frame should take, in milliseconds, and from where on frames are being dropped. */
const GOOD = 1000 / 60;
const LATE = 18.6;
/** A graphics card that is done sooner than this is not what frames are waiting for. */
const BUSY = 11;
/** And one that is done sooner than this has room for the next grade up, which costs up to 1.7 times as much. */
const EASY = 7;
/** With everything given up and still this slow, a still picture is the better picture. */
const HOPELESS = 90;

const kept = () => {
  try {
    const v = Number(sessionStorage.getItem(KEY));
    return v > 0 && v <= LAST ? Math.floor(v) : 0;
  } catch {
    return 0;
  }
};

export class Pace {
  grade = kept();
  /** The slowest machines: there is nothing left to give up. */
  hopeless = false;
  private took: number[] = [];
  private span = 0;
  /** frames to let pass before counting, while the last change settles */
  private rest = 30;
  /** the finest grade worth trying: one that was tried again and was still too much is not */
  private finest = 0;
  private climbed = false;
  /** how many times in a row it has gone well, or gone nowhere */
  private well = 0;
  private lost = 0;
  /** how long the graphics card was at work on some of those frames */
  private work: number[] = [];

  get sea() {
    return GRADES[this.grade]![0];
  }

  get other() {
    return GRADES[this.grade]![1];
  }

  /** The page was hidden or has just come back: what was counted means nothing. */
  again() {
    this.took.length = this.work.length = 0;
    this.span = 0;
    this.rest = Math.max(this.rest, 12);
  }

  /** Whether to time the graphics card on this frame: only when the answer could change something, and not on all of them. */
  get asks() {
    const n = this.took.length;
    return n > 3 && n % 3 === 1 && (this.span / n > LATE || (this.grade > this.finest && this.well > 3));
  }

  /** What the graphics card needed for one frame, in milliseconds. */
  worked(ms: number) {
    this.work.push(ms);
  }

  /** Tell it how long the last frame took, in milliseconds. True when the grade has changed. */
  frame(ms: number): boolean {
    if (this.rest > 0) {
      // on a slow machine thirty frames are a long time
      this.rest -= Math.max(1, ms / GOOD);
      return false;
    }
    this.took.push(ms);
    this.span += ms;
    if (this.span < 500 || (this.took.length < 14 && this.span < 1400)) return false;
    // the mean, because a machine that is just too slow drops every fourth frame; without the few longest, because a hiccup is no measure
    const most = this.took.sort((a, b) => a - b).slice(0, Math.ceil(this.took.length * 0.92));
    const mid = most.reduce((a, b) => a + b, 0) / most.length;
    const work = this.work.sort((a, b) => a - b)[this.work.length >> 1] ?? Infinity;
    this.took.length = this.work.length = 0;
    this.span = 0;
    // a browser that saves the battery shows 30 frames whatever is drawn: fewer pixels would only be fewer pixels
    const capped = mid > LATE && work < BUSY;
    if (mid <= LATE || capped) {
      this.lost = 0;
      // whatever kept the machine busy may be over: go back up one grade at a time
      if (++this.well >= 6 && work < EASY && this.grade > this.finest) {
        this.climbed = true;
        return this.set(this.grade - 1);
      }
      // nothing to win back: look again now and then
      if (capped && this.grade <= this.finest) this.rest = 240;
      return false;
    }
    if (this.climbed && this.well < 6) this.finest = this.grade + 1;
    if (this.grade < LAST) return this.set(Math.min(LAST, this.grade + (mid > 60 ? 3 : mid > 30 ? 2 : 1)));
    this.hopeless = mid > HOPELESS && ++this.lost > 3;
    return this.hopeless;
  }

  private set(grade: number): boolean {
    const changed = grade !== this.grade;
    this.grade = grade;
    this.rest = 8;
    this.well = this.lost = 0;
    try {
      sessionStorage.setItem(KEY, String(grade));
    } catch {
      // private windows may not keep anything; then the next page finds out for itself
    }
    return changed;
  }
}
