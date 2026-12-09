import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';

export { loadRoleConfiguration, resolveProfileModel } from './role-config.js';
export type { RoleCapabilities, RoleConfiguration, RoleProfile } from './role-config.js';

export default function dokana(_pi: ExtensionAPI): void {
  // Foundation only: no tasks or hooks are registered yet.
}
