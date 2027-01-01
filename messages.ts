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
		undoToolbarLabel: "Message actions",
		timeJustNow: "just now",
		timeMinutesAgo: (minutes: number) => `${formatNumber(minutes)}m ago`,
		timeHoursAgo: (hours: number) => `${formatNumber(hours)}h ago`,
		copyMessage: "Copy message",
		copiedStatus: "Message copied",
		copyFailedStatus: "Copy failed",
		undoToHere: "Undo to this point",
		undoDialogTitle: "Undo to this point?",
		undoLoadingPreview: "Checking changes…",
		undoRewindsTurns: (count: number) =>
			count === 1
				? "Rewinds 1 turn and puts your message back in the box to edit."
				: `Rewinds ${formatNumber(count)} turns and puts your message back in the box to edit.`,
		undoBusyWarning: "Wait for the current response to finish or stop it before undoing.",
		undoRemoteWarning:
			"Some edits ran on a remote machine or sandbox and cannot be restored automatically. The conversation will still rewind.",
		undoBashWarning: "Shell commands ran in these turns; their side effects cannot be reverted automatically.",
		undoLargeSkipped: (count: number) =>
			count === 1
				? "1 file larger than 5 MB was not checkpointed."
				: `${formatNumber(count)} files larger than 5 MB were not checkpointed.`,
		undoUncheckpointedSkipped: (count: number) =>
			count === 1
				? "1 edited file no longer has a saved checkpoint and will be left as is."
				: `${formatNumber(count)} edited files no longer have saved checkpoints and will be left as is.`,
		undoRestoreFilesToggle: (count: number) =>
			count === 1 ? "Also restore 1 edited file" : `Also restore ${formatNumber(count)} edited files`,
		undoFileRestore: "Restore",
		undoFileDelete: "Delete",
		undoFileModified: "Modified",
		undoOverwriteConflicts: (count: number) =>
			count === 1
				? "Overwrite 1 file modified after this turn"
				: `Overwrite ${formatNumber(count)} files modified after this turn`,
		undoCancel: "Cancel",
		undoConfirm: "Undo",
		redoAction: "Redo",
		undoRetry: "Retry restore",
		undoDismiss: "Dismiss",
		redoBanner: (summary: string) =>
			summary.length > 0 ? `Rewound before “${summary}”.` : "Conversation rewound.",
		redoBannerWithFiles: (summary: string, files: number) =>
			summary.length > 0
				? `Rewound before “${summary}” · restored ${formatNumber(files)} ${files === 1 ? "file" : "files"}.`
				: `Conversation rewound · restored ${formatNumber(files)} ${files === 1 ? "file" : "files"}.`,
		redoBannerWithSkipped: (summary: string, files: number, skipped: number) =>
			summary.length > 0
				? `Rewound before “${summary}” · restored ${formatNumber(files)}, skipped ${formatNumber(skipped)} modified.`
				: `Conversation rewound · restored ${formatNumber(files)}, skipped ${formatNumber(skipped)} modified.`,
		redoBannerSkippedOnly: (summary: string, skipped: number) =>
			summary.length > 0
				? `Rewound before “${summary}” · skipped ${formatNumber(skipped)} modified ${skipped === 1 ? "file" : "files"}.`
				: `Conversation rewound · skipped ${formatNumber(skipped)} modified ${skipped === 1 ? "file" : "files"}.`,
		undoApplyFailed: (error: string) => `Conversation rewound, but restoring files had issues: ${error}`,
		redoApplyFailed: (error: string) => `Conversation restored, but restoring files had issues: ${error}`,
		redoSkippedNotice: (count: number) =>
			count === 1
				? "Conversation restored, but kept 1 file you modified after undoing."
				: `Conversation restored, but kept ${formatNumber(count)} files you modified after undoing.`,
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
		undoToolbarLabel: "Thao tác tin nhắn",
		timeJustNow: "vừa xong",
		timeMinutesAgo: (minutes: number) => `${formatNumber(minutes)} phút trước`,
		timeHoursAgo: (hours: number) => `${formatNumber(hours)} giờ trước`,
		copyMessage: "Sao chép tin nhắn",
		copiedStatus: "Đã sao chép tin nhắn",
		copyFailedStatus: "Sao chép thất bại",
		undoToHere: "Hoàn tác về điểm này",
		undoDialogTitle: "Hoàn tác về điểm này?",
		undoLoadingPreview: "Đang kiểm tra thay đổi…",
		undoRewindsTurns: (count: number) =>
			`Quay lại trước ${formatNumber(count)} lượt và đưa tin nhắn của bạn lại ô nhập để sửa.`,
		undoBusyWarning: "Hãy chờ lượt trả lời hiện tại xong hoặc bấm dừng trước khi hoàn tác.",
		undoRemoteWarning:
			"Một số thay đổi chạy trên máy từ xa hoặc sandbox nên không thể tự khôi phục file. Cuộc hội thoại vẫn sẽ quay lại.",
		undoBashWarning: "Các lượt này có chạy lệnh shell; tác động của lệnh shell không thể tự hoàn tác.",
		undoLargeSkipped: (count: number) =>
			`${formatNumber(count)} file lớn hơn 5 MB không được lưu bản sao khôi phục.`,
		undoUncheckpointedSkipped: (count: number) =>
			`${formatNumber(count)} file đã sửa không còn bản sao khôi phục nên sẽ được giữ nguyên.`,
		undoRestoreFilesToggle: (count: number) => `Khôi phục luôn ${formatNumber(count)} file đã sửa`,
		undoFileRestore: "Khôi phục",
		undoFileDelete: "Xoá file mới",
		undoFileModified: "Đã bị sửa",
		undoOverwriteConflicts: (count: number) =>
			`Ghi đè ${formatNumber(count)} file đã được chỉnh sửa sau lượt này`,
		undoCancel: "Huỷ",
		undoConfirm: "Hoàn tác",
		redoAction: "Làm lại",
		undoRetry: "Thử khôi phục lại",
		undoDismiss: "Đóng",
		redoBanner: (summary: string) =>
			summary.length > 0 ? `Đã hoàn tác về trước “${summary}”.` : "Đã hoàn tác cuộc hội thoại.",
		redoBannerWithFiles: (summary: string, files: number) =>
			summary.length > 0
				? `Đã hoàn tác về trước “${summary}” · khôi phục ${formatNumber(files)} file.`
				: `Đã hoàn tác · khôi phục ${formatNumber(files)} file.`,
		redoBannerWithSkipped: (summary: string, files: number, skipped: number) =>
			summary.length > 0
				? `Đã hoàn tác về trước “${summary}” · khôi phục ${formatNumber(files)} file, giữ nguyên ${formatNumber(skipped)} file bạn đã sửa.`
				: `Đã hoàn tác · khôi phục ${formatNumber(files)} file, giữ nguyên ${formatNumber(skipped)} file bạn đã sửa.`,
		redoBannerSkippedOnly: (summary: string, skipped: number) =>
			summary.length > 0
				? `Đã hoàn tác về trước “${summary}” · giữ nguyên ${formatNumber(skipped)} file bạn đã sửa.`
				: `Đã hoàn tác · giữ nguyên ${formatNumber(skipped)} file bạn đã sửa.`,
		undoApplyFailed: (error: string) => `Đã hoàn tác hội thoại nhưng khôi phục file gặp lỗi: ${error}`,
		redoApplyFailed: (error: string) => `Đã khôi phục hội thoại nhưng khôi phục file gặp lỗi: ${error}`,
		redoSkippedNotice: (count: number) =>
			`Đã khôi phục hội thoại, nhưng giữ nguyên ${formatNumber(count)} file bạn đã chỉnh sửa sau khi hoàn tác.`,
	},
});
