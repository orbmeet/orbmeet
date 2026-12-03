import { getPlatformEnvironment, type PlatformEnvironment } from "@/lib/browser-capabilities";
import { resolveAudioPolicy, type AudioPolicy } from "./audio-policy";

export type { AudioPolicy };

export function getAudioPolicyForEnvironment(env: PlatformEnvironment): AudioPolicy {
  return resolveAudioPolicy(env);
}

export function getActiveAudioPolicy(): AudioPolicy {
  return getAudioPolicyForEnvironment(getPlatformEnvironment());
}
