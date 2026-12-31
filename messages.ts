import { lookPlugin } from "./plugin.ts";

export const messages = lookPlugin.messages({
	en: { projects: "Projects", sessions: "Sessions" },
	vi: { projects: "Dự án", sessions: "Phiên" },
});
