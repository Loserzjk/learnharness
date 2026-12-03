"use client";

import { useRef, useState, type FormEvent } from "react";

export interface PaperFigurePatchPayload {
	path: string;
	label?: string;
	summary?: string;
	decorative?: boolean;
	reset?: boolean;
}

interface PaperFigureEditFormProps {
	figurePath: string;
	initialLabel?: string;
	initialSummary?: string;
	initialDecorative?: boolean;
	testIdPrefix?: string;
	onSave: (patch: PaperFigurePatchPayload) => Promise<void>;
	onCancel: () => void;
}

export function PaperFigureEditForm({
	figurePath,
	initialLabel = "",
	initialSummary = "",
	initialDecorative = false,
	testIdPrefix = "paper-figure-edit",
	onSave,
	onCancel,
}: PaperFigureEditFormProps) {
	const labelRef = useRef<HTMLInputElement | null>(null);
	const summaryRef = useRef<HTMLInputElement | null>(null);
	const [decorative, setDecorative] = useState(initialDecorative);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const submitEdit = async () => {
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			const nextLabel = (labelRef.current?.value ?? initialLabel).trim();
			const nextSummary = (summaryRef.current?.value ?? initialSummary).trim();
			await onSave({
				path: figurePath,
				label: decorative ? "" : nextLabel,
				summary: nextSummary,
				decorative,
			});
			onCancel();
		} catch (err) {
			setError(err instanceof Error ? err.message : "保存失败");
		} finally {
			setSubmitting(false);
		}
	};

	const handleSubmit = (e: FormEvent) => {
		e.preventDefault();
		void submitEdit();
	};

	const handleReset = async () => {
		if (submitting) return;
		setSubmitting(true);
		setError(null);
		try {
			await onSave({ path: figurePath, reset: true });
			onCancel();
		} catch (err) {
			setError(err instanceof Error ? err.message : "重置失败");
		} finally {
			setSubmitting(false);
		}
	};

	return (
		<form
			data-testid={`${testIdPrefix}-form`}
			onSubmit={handleSubmit}
			className="mt-1.5 flex flex-col gap-1.5 rounded-md border border-border/70 bg-background/95 p-2 text-[11px]"
		>
			<div className="flex items-center gap-1.5">
				<label className="w-12 shrink-0 text-muted-foreground">编号</label>
				<input
					ref={labelRef}
					type="text"
					data-testid={`${testIdPrefix}-label`}
					defaultValue={initialLabel}
					disabled={decorative || submitting}
					placeholder="如 Fig. 1d、Fig. 5d–f、Table 1"
					className="min-w-0 flex-1 rounded border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-foreground outline-none focus:border-primary disabled:opacity-50"
				/>
			</div>
			<div className="flex items-center gap-1.5">
				<label className="w-12 shrink-0 text-muted-foreground">摘要</label>
				<input
					ref={summaryRef}
					type="text"
					data-testid={`${testIdPrefix}-summary`}
					defaultValue={initialSummary}
					disabled={submitting}
					placeholder="简短图表说明"
					className="min-w-0 flex-1 rounded border border-border/70 bg-background px-1.5 py-0.5 text-[11px] text-foreground outline-none focus:border-primary disabled:opacity-50"
				/>
			</div>
			<div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
				<label className="inline-flex cursor-pointer items-center gap-1 text-muted-foreground">
					<input
						type="checkbox"
						data-testid={`${testIdPrefix}-decorative`}
						checked={decorative}
						disabled={submitting}
						onChange={(e) => setDecorative(e.target.checked)}
						className="size-3 rounded border-border"
					/>
					<span>标记为装饰杂图</span>
				</label>
				<div className="flex items-center gap-1.5">
					<button
						type="button"
						data-testid={`${testIdPrefix}-reset`}
						disabled={submitting}
						onClick={() => void handleReset()}
						className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
					>
						重置为自动识别
					</button>
					<button
						type="button"
						disabled={submitting}
						onClick={onCancel}
						className="rounded px-1.5 py-0.5 text-[10px] text-muted-foreground hover:bg-muted hover:text-foreground disabled:opacity-50"
					>
						取消
					</button>
					<button
						type="button"
						data-testid={`${testIdPrefix}-save`}
						disabled={submitting}
						onClick={() => void submitEdit()}
						className="rounded bg-primary px-2 py-0.5 text-[10px] font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-50"
					>
						{submitting ? "保存中…" : "保存"}
					</button>
				</div>
			</div>
			{error && (
				<div data-testid={`${testIdPrefix}-error`} className="text-[10px] text-destructive">
					{error}
				</div>
			)}
		</form>
	);
}
