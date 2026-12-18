import {
  AnimationMixer,
  LoopOnce,
  LoopRepeat,
  type AnimationAction,
  type AnimationClip,
  type Object3D,
} from "three";

/** One mixer, its cached actions, and the one playing. */
export type ClipPlayer = {
  mixer: AnimationMixer;
  actions: Map<string, AnimationAction>;
  currentAction: AnimationAction | null;
};

/** A player whose mixer drives `target` with every clip of `clips`, none playing. */
export function createClipPlayer(
  target: Object3D,
  clips: readonly AnimationClip[],
  speed: number,
  loop: boolean,
): ClipPlayer {
  const mixer = new AnimationMixer(target);
  const actions = new Map<string, AnimationAction>();
  for (const clip of clips) {
    const action = mixer.clipAction(clip);
    action.setLoop(loop ? LoopRepeat : LoopOnce, Infinity);
    action.setEffectiveTimeScale(speed);
    action.setEffectiveWeight(0);
    action.enabled = true;
    actions.set(clip.name, action);
  }
  return { mixer, actions, currentAction: null };
}

/** Plays clip `name` from its start. */
export function playClip(player: ClipPlayer, name: string): void {
  const action = player.actions.get(name);
  if (!action) return;
  if (player.currentAction && player.currentAction !== action) {
    player.currentAction.stop();
  }
  action.reset();
  action.setEffectiveWeight(1);
  action.play();
  player.currentAction = action;
}

export function stopClip(player: ClipPlayer): void {
  if (player.currentAction) {
    player.currentAction.stop();
    player.currentAction = null;
  }
}

export function setClipSpeed(player: ClipPlayer, speed: number): void {
  for (const action of player.actions.values()) {
    action.setEffectiveTimeScale(speed);
  }
}

export function setClipLoop(player: ClipPlayer, loop: boolean): void {
  for (const action of player.actions.values()) {
    action.setLoop(loop ? LoopRepeat : LoopOnce, Infinity);
  }
}
