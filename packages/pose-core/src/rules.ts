/**
 * Geometry rules on top of the classifier, ported from
 * backend/utils/pose_rules.py (see there for why and how the thresholds were
 * chosen). Upward dog vs cobra: when cobra is the top class, the arms and legs
 * are near-straight and the hips and knees are off the floor (but the hips not
 * lunge-high), the answer becomes upward dog. Tree vs standing poses: when tree
 * is the top class but both knees are straight and both feet level, the answer
 * becomes the classifier's second choice.
 */

export interface UpwardDogRule {
  upwardDogMinElbowDeg: number;
  upwardDogMinHipLift: number;
  upwardDogMinKneeLift: number;
  upwardDogMaxHipLift: number;
  upwardDogMinKneeDeg: number;
}

export interface TreeRule {
  treeStraightKneeDeg: number;
  treeLevelFeetGap: number;
}

export type PoseRules = UpwardDogRule & TreeRule;

// (shoulder, elbow, wrist, hip, knee, ankle) per side, as indices into the
// 17 keypoints; features hold (x, y) pairs, so x = 2i and y = 2i + 1.
const SIDES = [
  [5, 7, 9, 11, 13, 15],
  [6, 8, 10, 12, 14, 16],
] as const;

function angleDeg(ax: number, ay: number, vx: number, vy: number, bx: number, by: number): number {
  const ux = ax - vx, uy = ay - vy, wx = bx - vx, wy = by - vy;
  const cos = (ux * wx + uy * wy) / (Math.hypot(ux, uy) * Math.hypot(wx, wy) + 1e-9);
  return (Math.acos(Math.min(1, Math.max(-1, cos))) * 180) / Math.PI;
}

export interface ProneLift {
  elbowDeg: number;
  hipLift: number;
  kneeLift: number;
}

/**
 * Elbow angle (degrees), hip lift and knee lift averaged over both sides, from
 * one normalized feature vector. The floor is the line through the wrist and
 * ankle; lift is height above it in units of shoulder-to-hip length.
 */
export function proneLift(features: ArrayLike<number>): ProneLift {
  const p = (i: number) => [features[2 * i]!, features[2 * i + 1]!] as const;
  let elbowDeg = 0;
  let hipLift = 0;
  let kneeLift = 0;
  for (const [sh, el, wr, hip, kn, an] of SIDES) {
    const [shx, shy] = p(sh);
    const [elx, ely] = p(el);
    const [wrx, wry] = p(wr);
    const [hx, hy] = p(hip);
    const [kx, ky] = p(kn);
    const [ax, ay] = p(an);

    elbowDeg += angleDeg(shx, shy, elx, ely, wrx, wry);

    const flx = ax - wrx, fly = ay - wry;
    let nx = fly, ny = -flx;
    const norm = Math.hypot(nx, ny) + 1e-9;
    nx /= norm;
    ny /= norm;
    // Point the normal up the image (image y grows downward).
    if (ny > 0) {
      nx = -nx;
      ny = -ny;
    }
    const torso = Math.hypot(shx - hx, shy - hy) + 1e-9;
    hipLift += ((hx - wrx) * nx + (hy - wry) * ny) / torso;
    kneeLift += ((kx - wrx) * nx + (ky - wry) * ny) / torso;
  }
  return { elbowDeg: elbowDeg / 2, hipLift: hipLift / 2, kneeLift: kneeLift / 2 };
}

/** The more bent of the two knees (hip-knee-ankle angle, degrees). */
export function minKneeAngle(features: ArrayLike<number>): number {
  const f = (i: number) => features[i]!;
  return Math.min(
    ...SIDES.map(([, , , hip, kn, an]) =>
      angleDeg(f(2 * hip), f(2 * hip + 1), f(2 * kn), f(2 * kn + 1), f(2 * an), f(2 * an + 1)),
    ),
  );
}

export function looksLikeUpwardDog(features: ArrayLike<number>, rule: UpwardDogRule): boolean {
  const { elbowDeg, hipLift, kneeLift } = proneLift(features);
  return (
    elbowDeg >= rule.upwardDogMinElbowDeg &&
    hipLift >= rule.upwardDogMinHipLift &&
    hipLift <= rule.upwardDogMaxHipLift &&
    kneeLift >= rule.upwardDogMinKneeLift &&
    minKneeAngle(features) >= rule.upwardDogMinKneeDeg
  );
}

/** Vertical distance between the ankles, in torso lengths (shoulder to hip midpoints). */
export function ankleGap(features: ArrayLike<number>): number {
  const f = (i: number) => features[i]!;
  const torso =
    Math.hypot(
      (f(2 * 5) + f(2 * 6)) / 2 - (f(2 * 11) + f(2 * 12)) / 2,
      (f(2 * 5 + 1) + f(2 * 6 + 1)) / 2 - (f(2 * 11 + 1) + f(2 * 12 + 1)) / 2,
    ) + 1e-9;
  return Math.abs(f(2 * 15 + 1) - f(2 * 16 + 1)) / torso;
}

/** Both knees straight and both feet level: not a tree pose. */
export function bothFeetDown(features: ArrayLike<number>, rule: TreeRule): boolean {
  return minKneeAngle(features) >= rule.treeStraightKneeDeg && ankleGap(features) < rule.treeLevelFeetGap;
}

function argmax(values: Float32Array, skip = -1): number {
  let best = -1;
  for (let j = 0; j < values.length; j++) {
    if (j !== skip && (best < 0 || values[j]! > values[best]!)) best = j;
  }
  return best;
}

/**
 * Returns `probabilities` with the rules applied; each swaps two values:
 * cobra on top and the body lifted -> cobra and upward dog swap; tree on top
 * with both feet down -> tree swaps with the second choice.
 */
export function applyPoseRules(
  features: ArrayLike<number>,
  probabilities: Float32Array,
  labels: readonly string[],
  rules: PoseRules,
): Float32Array {
  const out = Float32Array.from(probabilities);
  const swap = (a: number, b: number) => ([out[a], out[b]] = [out[b]!, out[a]!]);
  const cobra = labels.indexOf("cobra_pose");
  const updog = labels.indexOf("upward_dog");
  if (cobra >= 0 && updog >= 0 && argmax(out) === cobra && looksLikeUpwardDog(features, rules)) {
    swap(cobra, updog);
  }
  const tree = labels.indexOf("tree_pose");
  if (tree >= 0 && out.length > 1 && argmax(out) === tree && bothFeetDown(features, rules)) {
    swap(tree, argmax(out, tree));
  }
  return out;
}
