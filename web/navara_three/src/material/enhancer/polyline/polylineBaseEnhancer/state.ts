import { SOLID_DASH_ROW } from "../../../../lineDash";

import { MAX_LINE_GRADIENT_RAMP_WIDTH } from "./gradient";
import type { PolylineBaseProps, PolylineBaseState } from "./types";

export const DEFAULT_BASE_PROPS: Required<
  Omit<
    PolylineBaseProps,
    | "batchDataTexture"
    | "batchTransitionTime"
    | "minMaxHeight"
    | "groundHeightRange"
    | "viewportAndPixelRatio"
    | "frustumNearFar"
    | "frustumRatio"
    | "horizonMinHeight"
    | "globeDepth"
    | "globeNormal"
    | "inverseProjectionMatrix"
    | "lineDashAtlas"
    | "lineDashSegments"
    | "gradient"
    | "gradientRange"
    | "gradientMaxWidth"
  >
> = {
  color: 0xffffff,
  transparent: false,
  opacity: 1.0,
  depthWrite: true,
  addHeight: 0,
  width: 1,
  maxWidth: 1000,
  blur: 0,
  dashRow: SOLID_DASH_ROW,
  isTexturized: false,
  drapeRtSize: 512,
  pickable: false,
  groundCulling: false,
  useGroundNormals: false,
  effectIdsMask: 0,
  emissiveColor: 0,
  emissiveIntensity: 0,
  useRTE: false,
  batchColorEnabled: false,
  batchBlurEnabled: false,
};

/** Default state derived from DEFAULT_BASE_PROPS */
export const DEFAULT_BASE_STATE: PolylineBaseState = {
  useRTE: DEFAULT_BASE_PROPS.useRTE,
  isTexturized: DEFAULT_BASE_PROPS.isTexturized,
  drapeRtSize: DEFAULT_BASE_PROPS.drapeRtSize,
  pickable: DEFAULT_BASE_PROPS.pickable,
  groundCulling: DEFAULT_BASE_PROPS.groundCulling,
  useGroundNormals: DEFAULT_BASE_PROPS.useGroundNormals,
  effectIdsMask: DEFAULT_BASE_PROPS.effectIdsMask,
  emissiveColor: DEFAULT_BASE_PROPS.emissiveColor,
  emissiveIntensity: DEFAULT_BASE_PROPS.emissiveIntensity,
  minMaxHeight: [0, 0],
  groundHeightRange: [0, 0],
  addHeight: DEFAULT_BASE_PROPS.addHeight,
  width: DEFAULT_BASE_PROPS.width,
  maxWidth: DEFAULT_BASE_PROPS.maxWidth,
  blur: DEFAULT_BASE_PROPS.blur,
  gradient: null,
  gradientRange: [0, 1],
  gradientMaxWidth: MAX_LINE_GRADIENT_RAMP_WIDTH,
  dashRow: DEFAULT_BASE_PROPS.dashRow,
  color: DEFAULT_BASE_PROPS.color,
  transparent: DEFAULT_BASE_PROPS.transparent,
  opacity: DEFAULT_BASE_PROPS.opacity,
  batchColorEnabled: DEFAULT_BASE_PROPS.batchColorEnabled,
  batchBlurEnabled: DEFAULT_BASE_PROPS.batchBlurEnabled,
};

/**
 * A blur as the shaders take it: at least 0, as MapLibre's `line-blur`. Only
 * the batch texture's "use the material's blur" sentinel is negative.
 */
export const clampLineBlur = (blur: number): number => (blur > 0 ? blur : 0);

/** Whether the line's edge fades out, from the material or per feature. */
export const hasLineBlur = (state: PolylineBaseState): boolean =>
  state.blur > 0 || state.batchBlurEnabled;

/**
 * Whether the line draws translucent pixels, which only blending draws: it
 * asked for `transparent`, its edge fades out, or its gradient has a
 * translucent stop.
 */
export const drawsTranslucent = (state: PolylineBaseState): boolean =>
  state.transparent ||
  hasLineBlur(state) ||
  (state.gradient?.translucent ?? false);

/**
 * Update immutable state from props.
 * Props override currentState values; missing props fall back to currentState.
 * Pass DEFAULT_BASE_STATE as currentState for initial mount.
 *
 * @param props - The props to apply
 * @param currentState - The current state to use as fallback (use DEFAULT_BASE_STATE for mount)
 */
export const updateState = (
  props: PolylineBaseProps,
  currentState: PolylineBaseState,
): PolylineBaseState => {
  const isTexturized = props.isTexturized ?? currentState.isTexturized;

  return {
    // RTE cannot change after mount - always preserve current value
    useRTE: currentState.useRTE,
    isTexturized,
    drapeRtSize: props.drapeRtSize ?? currentState.drapeRtSize,
    pickable: props.pickable ?? currentState.pickable,
    groundCulling: props.groundCulling ?? currentState.groundCulling,
    useGroundNormals: props.useGroundNormals ?? currentState.useGroundNormals,
    effectIdsMask: props.effectIdsMask ?? currentState.effectIdsMask,
    emissiveColor: props.emissiveColor ?? currentState.emissiveColor,
    emissiveIntensity:
      props.emissiveIntensity ?? currentState.emissiveIntensity,
    minMaxHeight: props.minMaxHeight ?? currentState.minMaxHeight,
    groundHeightRange:
      props.groundHeightRange ?? currentState.groundHeightRange,
    addHeight: props.addHeight ?? currentState.addHeight,
    width: props.width ?? currentState.width,
    maxWidth: props.maxWidth ?? currentState.maxWidth,
    blur: props.blur != null ? clampLineBlur(props.blur) : currentState.blur,
    gradient:
      props.gradient !== undefined ? props.gradient : currentState.gradient,
    gradientRange: props.gradientRange ?? currentState.gradientRange,
    gradientMaxWidth: props.gradientMaxWidth ?? currentState.gradientMaxWidth,
    dashRow: props.dashRow ?? currentState.dashRow,
    color: props.color ?? currentState.color,
    transparent: props.transparent ?? currentState.transparent,
    opacity: props.opacity ?? currentState.opacity,
    // batchColorEnabled can only transition from false to true, never back
    batchColorEnabled:
      currentState.batchColorEnabled || !!props.batchColorEnabled,
    batchBlurEnabled: currentState.batchBlurEnabled || !!props.batchBlurEnabled,
  };
};
