export { loadRoleConfiguration, resolveProfileModel } from './role-config.js';
export type { RoleCapabilities, RoleConfiguration, RoleProfile } from './role-config.js';

/** The old Pi extension no longer hosts a Dokana engine. */
export default function dokana(): never {
  throw new Error('Dokana is a standalone CLI; remove this Pi extension and run pi-dokana.');
}
