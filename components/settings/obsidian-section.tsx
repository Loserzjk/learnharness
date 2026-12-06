"use client";

import { useEffect, useRef, useState } from "react";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { FACTORY_SETTINGS, ROLE_SLOT, type AgentSettings, type ObsidianSettings } from "@/src/core";
import { SettingsGroup, SettingsRow, Toggle } from "./controls.tsx";
import { ModelThinkingRow, composeRoleModel } from "./agent-section.tsx";
import { useModelCatalog } from "@/components/model-catalog";
import { useOptionalInteractionLayers } from "@/components/interaction-layers";
import { populateLevel } from "@/components/thinking-default";
import { prettyModel } from "@/components/usage-format";

const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

interface ValidationState {
	status: "idle" | "checking" | "valid" | "invalid";
	message?: string;
}

export function ObsidianSection({
	obsidian,
	onSectionChange,
	agent,
	onAgentChange,
}: {
	obsidian: ObsidianSettings | undefined;
	onSectionChange: (section: "obsidian", next: ObsidianSettings) => Promise<boolean> | boolean;
	agent?: AgentSettings;
	onAgentChange?: (next: AgentSettings, confirms?: (stored: AgentSettings) => boolean) => void;
}) {
	const [vaultPath, setVaultPath] = useState(obsidian?.vaultPath ?? "");
	const [rootFolder, setRootFolder] = useState(obsidian?.rootFolder ?? FACTORY_SETTINGS.obsidian.rootFolder);
	const [autoSync, setAutoSync] = useState(obsidian?.autoSync ?? FACTORY_SETTINGS.obsidian.autoSync);
	const [includePaperPdf, setIncludePaperPdf] = useState(
		obsidian?.includePaperPdf ?? FACTORY_SETTINGS.obsidian.includePaperPdf,
	);
	const [validation, setValidation] = useState<ValidationState>({ status: "idle" });
	const [saving, setSaving] = useState(false);
	const [openMenu, setOpenMenu] = useState<"model" | "thinking" | null>(null);
	const menuAnchorRef = useRef<HTMLSpanElement | null>(null);
	const { catalog: catalogRes } = useModelCatalog();
	const interactions = useOptionalInteractionLayers();
	const catalog = catalogRes?.models;
	const cheapSlotPin = catalogRes?.slots?.cheap;

	useEffect(() => {
		if (!openMenu) return;
		const onPointerDown = (e: PointerEvent) => {
			const testid = openMenu === "model" ? "obsidian-deepen-model-menu" : "obsidian-deepen-thinking-menu";
			if (interactions && !interactions.isElementEligible(document.querySelector<HTMLElement>(`[data-testid="${testid}"]`))) return;
			const target = e.target as Node;
			if (menuAnchorRef.current?.contains(target)) return;
			if (target instanceof Element && target.closest("[data-lh-menu]")) return;
			setOpenMenu(null);
		};
		document.addEventListener("pointerdown", onPointerDown);
		return () => document.removeEventListener("pointerdown", onPointerDown);
	}, [openMenu, interactions]);

	useEffect(() => {
		setVaultPath(obsidian?.vaultPath ?? "");
		setRootFolder(obsidian?.rootFolder ?? FACTORY_SETTINGS.obsidian.rootFolder);
		setAutoSync(obsidian?.autoSync ?? FACTORY_SETTINGS.obsidian.autoSync);
		setIncludePaperPdf(obsidian?.includePaperPdf ?? FACTORY_SETTINGS.obsidian.includePaperPdf);
	}, [obsidian?.vaultPath, obsidian?.rootFolder, obsidian?.autoSync, obsidian?.includePaperPdf]);

	const hasDesktopPicker =
		typeof window !== "undefined" &&
		Boolean((window as unknown as { lh?: { chooseAttachmentFolder?: () => Promise<string | null> } }).lh?.chooseAttachmentFolder);

	async function validatePath(candidateVault: string, candidateRoot: string): Promise<boolean> {
		if (!candidateVault.trim()) {
			setValidation({ status: "invalid", message: "请输入或选择本地 Obsidian 同步库根目录。" });
			return false;
		}
		setValidation({ status: "checking" });
		try {
			const res = await fetch("/api/obsidian/validate", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ vaultPath: candidateVault, rootFolder: candidateRoot }),
			});
			const data = (await res.json()) as { ok: boolean; targetDir?: string; error?: string };
			if (!res.ok || !data.ok) {
				setValidation({ status: "invalid", message: data.error || "路径校验失败。" });
				return false;
			}
			setValidation({ status: "valid", message: `同步目标：${data.targetDir}` });
			return true;
		} catch {
			setValidation({ status: "invalid", message: "无法连接服务端校验路径。" });
			return false;
		}
	}

	async function handlePickFolder() {
		const picker = (window as unknown as { lh?: { chooseAttachmentFolder?: () => Promise<string | null> } }).lh?.chooseAttachmentFolder;
		if (!picker) return;
		const picked = await picker();
		if (!picked) return;
		setVaultPath(picked);
		const ok = await validatePath(picked, rootFolder);
		if (ok) {
			setSaving(true);
			try {
				await onSectionChange("obsidian", {
					vaultPath: picked,
					rootFolder,
					autoSync,
					includePaperPdf,
				});
			} finally {
				setSaving(false);
			}
		}
	}

	async function handleSave() {
		const ok = await validatePath(vaultPath, rootFolder);
		if (!ok) return;
		setSaving(true);
		try {
			await onSectionChange("obsidian", {
				vaultPath: vaultPath.trim(),
				rootFolder,
				autoSync,
				includePaperPdf,
			});
		} finally {
			setSaving(false);
		}
	}

	const deepenOverride = agent?.models?.atomicDeepener;
	const deepenProvider = deepenOverride?.model?.provider ?? "";
	const deepenModelId = deepenOverride?.model?.id ?? "";
	const deepenThinking = deepenOverride?.thinkingLevel ?? "";
	const defaultSlot = ROLE_SLOT.atomicDeepener;
	const effectiveCoord = deepenOverride?.model ?? cheapSlotPin?.model;
	const chosenDeepenModel = effectiveCoord
		? catalog?.find((m) => m.id === effectiveCoord.id && m.provider === effectiveCoord.provider)
		: undefined;
	const deepenLevels = chosenDeepenModel ? chosenDeepenModel.supportedLevels : THINKING_LEVELS;
	const cheapModelHint = cheapSlotPin?.model ? `跟随 ${defaultSlot} (${prettyModel(cheapSlotPin.model.id)})` : `跟随 ${defaultSlot} 槽位`;
	const cheapThinkingHint = cheapSlotPin?.thinkingLevel ? `跟随 (${cheapSlotPin.thinkingLevel})` : "跟随槽位";

	return (
		<>
		<SettingsGroup label="Obsidian 同步库" testid="obsidian-settings-group">
			<SettingsRow
				label="Vault 根目录"
				hint="本地 Obsidian 仓库根路径（桌面端可原生选择，浏览器端可手动输入）"
			>
				<div className="flex items-center gap-2">
					<input
						type="text"
						data-testid="obsidian-vault-path"
						value={vaultPath}
						onChange={(e) => {
							setVaultPath(e.target.value);
							setValidation({ status: "idle" });
						}}
						onBlur={() => {
							if (vaultPath.trim()) void validatePath(vaultPath, rootFolder);
						}}
						placeholder="/path/to/ObsidianVault"
						className="h-7 w-64 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none focus:border-ring"
					/>
					{hasDesktopPicker && (
						<button
							type="button"
							data-testid="obsidian-pick-folder"
							onClick={() => void handlePickFolder()}
							className="h-7 rounded-sm border border-border bg-background px-2.5 font-ui text-xs text-foreground transition-colors hover:bg-accent"
						>
							选择文件夹
						</button>
					)}
				</div>
			</SettingsRow>

			<SettingsRow
				label="托管子目录名"
				hint="默认 LearnHarness；留空则直接同步到 Vault 根目录"
			>
				<input
					type="text"
					data-testid="obsidian-root-folder"
					value={rootFolder}
					onChange={(e) => {
						setRootFolder(e.target.value);
						setValidation({ status: "idle" });
					}}
					placeholder="LearnHarness"
					className="h-7 w-64 rounded-sm border border-border bg-background px-2 font-ui text-xs text-foreground outline-none focus:border-ring"
				/>
			</SettingsRow>

			<SettingsRow
				label="自动增量同步"
				hint="默认关闭；开启后在会话回合或知识提取沉淀完成时自动同步当前会话"
			>
				<Toggle
					checked={autoSync}
					label="obsidian-auto-sync"
					onChange={(next) => {
						setAutoSync(next);
						if (vaultPath.trim()) {
							void onSectionChange("obsidian", {
								vaultPath: vaultPath.trim(),
								rootFolder,
								autoSync: next,
								includePaperPdf,
							});
						}
					}}
				/>
			</SettingsRow>

			<SettingsRow
				label="附带论文归档原件 PDF"
				hint="默认关闭（防止同步库体积过大）；开启后将论文归档原件 PDF 复制到「资源」目录并在总览页提供链接"
			>
				<Toggle
					checked={includePaperPdf}
					label="obsidian-include-paper-pdf"
					onChange={(next) => {
						setIncludePaperPdf(next);
						if (vaultPath.trim()) {
							void onSectionChange("obsidian", {
								vaultPath: vaultPath.trim(),
								rootFolder,
								autoSync,
								includePaperPdf: next,
							});
						}
					}}
				/>
			</SettingsRow>

			<div className="flex items-center justify-between gap-3 pt-1">
				<div data-testid="obsidian-validation-status" className="min-w-0 flex-1 text-xs">
					{validation.status === "checking" && <span className="text-muted-foreground">正在校验路径…</span>}
					{validation.status === "valid" && <span className="text-emerald-500">{validation.message}</span>}
					{validation.status === "invalid" && <span className="text-destructive">{validation.message}</span>}
				</div>
				<button
					type="button"
					data-testid="obsidian-save"
					disabled={saving}
					onClick={() => void handleSave()}
					className="h-7 rounded-sm border border-border bg-accent px-3 font-ui text-xs text-foreground transition-colors hover:bg-accent/80 disabled:opacity-50"
				>
					{saving ? "保存中…" : "校验并保存"}
				</button>
			</div>
		</SettingsGroup>

		<SettingsGroup label="原子笔记 AI 深化模型" testid="obsidian-deepen-settings-group">
			<ModelThinkingRow
				label="原子笔记深化模型"
				hint={`默认跟随 ${defaultSlot} 槽位；仅在用户手动触发「AI 深化」时调用，普通同步与离线导出始终零模型消耗`}
				rowTestid="obsidian-deepen-model-row"
				modelTestid="obsidian-deepen-model"
				modelMenuTestid="obsidian-deepen-model-menu"
				thinkingTestid="obsidian-deepen-thinking"
				thinkingMenuTestid="obsidian-deepen-thinking-menu"
				modelValue={deepenModelId ? prettyModel(deepenModelId) : ""}
				modelHint={deepenModelId ? `${deepenProvider}:${deepenModelId}` : undefined}
				modelEmptyLabel={cheapModelHint}
				modelTriggerWidthClass="min-w-28"
				thinkingValue={deepenThinking}
				thinkingEmptyLabel={cheapThinkingHint}
				thinkingTriggerWidthClass="w-24"
				effectiveThinkingLevel={deepenThinking || undefined}
				levels={deepenLevels}
				modelId={deepenModelId}
				provider={deepenProvider}
				vision={false}
				catalog={catalog}
				footer={
					catalog && catalog.length === 0
						? "暂无可用模型 — 请先在 Keys 中配置服务商密钥"
						: `默认跟随 ${defaultSlot} 槽位；可在此独立覆写模型或思考等级`
				}
				thisMenuOpen={openMenu}
				menuAnchorRef={menuAnchorRef}
				onToggleMenu={(kind) => setOpenMenu(openMenu === kind ? null : kind)}
				onCloseMenu={() => setOpenMenu(null)}
				onPickModel={(entry) => {
					const next = populateLevel(deepenThinking || undefined, entry.supportedLevels, entry.defaultThinkingLevel);
					onAgentChange?.(composeRoleModel(agent, "atomicDeepener", entry.provider, entry.id, next));
					setOpenMenu(null);
				}}
				onPickThinking={(level) => {
					onAgentChange?.(composeRoleModel(agent, "atomicDeepener", deepenProvider, deepenModelId, level));
					setOpenMenu(null);
				}}
				resetButton={
					deepenModelId || deepenThinking
						? {
								testid: "obsidian-deepen-model-reset",
								label: `恢复跟随 ${defaultSlot} 槽位`,
								onClick: () => {
									onAgentChange?.(composeRoleModel(agent, "atomicDeepener", "", "", ""));
									setOpenMenu(null);
								},
							}
						: undefined
				}
			/>
		</SettingsGroup>
		</>
	);
}
