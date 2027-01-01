import { formatNumber } from "@earendil-works/pi-roam/v1";
import { lookPlugin } from "./plugin.ts";

export const messages = lookPlugin.messages({
	en: {
		projects: "Projects",
		sessions: "Sessions",
		cardUpdated: "Updated steps",
		cardUpdating: "Updating steps",
		cardUpdatedTimes: (count: number, place: "first" | "later") =>
			count === 1
				? `${place === "first" ? "Updated" : "updated"} steps`
				: `${place === "first" ? "Updated" : "updated"} steps ${formatNumber(count)} times`,
		pillSteps: (done: number, total: number) => `${formatNumber(done)}/${formatNumber(total)} steps`,
		pillSkipped: (skipped: number) => `${formatNumber(skipped)} skipped`,
		pillFailed: (failed: number) => `${formatNumber(failed)} failed`,
		statusDone: "Done",
		statusInProgress: "In progress",
		statusPaused: "Paused",
		statusPending: "Pending",
		statusSkipped: "Skipped",
		statusFailed: "Failed",
	},
	vi: {
		projects: "Dự án",
		sessions: "Phiên",
		cardUpdated: "Cập nhật các bước",
		cardUpdating: "Đang cập nhật các bước",
		cardUpdatedTimes: (count: number, place: "first" | "later") =>
			count === 1
				? `${place === "first" ? "Đã cập nhật" : "đã cập nhật"} các bước`
				: `${place === "first" ? "Đã cập nhật" : "đã cập nhật"} các bước ${formatNumber(count)} lần`,
		pillSteps: (done: number, total: number) => `${formatNumber(done)}/${formatNumber(total)} bước`,
		pillSkipped: (skipped: number) => `bỏ qua ${formatNumber(skipped)}`,
		pillFailed: (failed: number) => `${formatNumber(failed)} lỗi`,
		statusDone: "Xong",
		statusInProgress: "Đang làm",
		statusPaused: "Tạm dừng",
		statusPending: "Chờ làm",
		statusSkipped: "Bỏ qua",
		statusFailed: "Lỗi",
	},
});
