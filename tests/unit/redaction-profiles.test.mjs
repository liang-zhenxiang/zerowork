/**
 * 脱敏工作台方案存储（`src/main/daemon/redaction-profiles.js`，#798）单元测试。
 */
import {
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
	REDACTION_PROFILE_STORE_REASONS,
	deleteRedactionProfile,
	deriveRedactionProfileId,
	inspectRedactionStore,
	isValidRedactionProfileId,
	listRedactionProfiles,
	readRedactionProfile,
	redactionProfilesDir,
	sampleRedactionProfiles,
	saveRedactionProfile,
} from "../../src/main/daemon/redaction-profiles.js";
import { normalizeRedactionProfile } from "../../src/main/daemon/redaction-core.js";

const ROOT = mkdtempSync(join(tmpdir(), "zw-redaction-profiles-"));
afterAll(() => {
	rmSync(ROOT, { recursive: true, force: true });
});

function makeWorkspace(name) {
	const dir = join(ROOT, name);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function recordedAudit() {
	const records = [];
	return { records, audit: (record) => records.push(record) };
}

const PROFILE = {
	name: "合同外发脱敏",
	description: "隐藏联系方式",
	categories: ["email", "phone"],
	customTerms: ["内部代号-绝密"],
};

describe("id 规则与内置示例", () => {
	it("id 只允许 Unicode 字母 / 数字 / _ / -，长度 1–64", () => {
		expect(isValidRedactionProfileId("合同外发脱敏")).toBe(true);
		expect(isValidRedactionProfileId("profile_v1-2")).toBe(true);
		expect(isValidRedactionProfileId("")).toBe(false);
		expect(isValidRedactionProfileId("a/b")).toBe(false);
		expect(isValidRedactionProfileId("a.b")).toBe(false);
		expect(isValidRedactionProfileId("a".repeat(65))).toBe(false);
		expect(isValidRedactionProfileId(null)).toBe(false);
	});

	it("deriveRedactionProfileId 清理非法字符、截断、空回落、冲突编号", () => {
		expect(deriveRedactionProfileId("合同 / 外发:脱敏")).toBe("合同-外发脱敏");
		expect(deriveRedactionProfileId("  ")).toBe("脱敏方案");
		expect(deriveRedactionProfileId("a".repeat(100)).length).toBeLessThanOrEqual(64);
		expect(deriveRedactionProfileId("合同", new Set(["合同"]))).toBe("合同-2");
		expect(deriveRedactionProfileId("合同", new Set(["合同", "合同-2", "合同-3"]))).toBe("合同-4");
	});

	it("内置两个示例合法、只读深拷贝且不写盘", () => {
		const samples = sampleRedactionProfiles();
		expect(samples.map((item) => item.key)).toEqual(["general_privacy", "contract_outbound"]);
		expect(samples.map((item) => item.name)).toEqual(["通用隐私清理", "合同外发脱敏"]);
		for (const sample of samples) {
			const normalized = normalizeRedactionProfile(sample);
			expect(normalized.ok).toBe(true);
			expect(normalized.profile.categories.length).toBeGreaterThanOrEqual(4);
		}
		samples[0].categories.length = 0;
		samples[0].customTerms.push("被改掉了");
		const again = sampleRedactionProfiles();
		expect(again[0].categories.length).toBe(6);
		expect(again[0].customTerms).toEqual([]);
	});
});

describe("列表、读取、保存与删除", () => {
	it("目录不存在时列表为空且不创建 .zerowork；读取 / 删除回 not-found", () => {
		const ws = makeWorkspace("empty");
		expect(listRedactionProfiles({ cwd: ws })).toEqual({ ok: true, profiles: [], unloaded: [] });
		expect(existsSync(join(ws, ".zerowork"))).toBe(false);
		expect(readRedactionProfile({ cwd: ws, id: "x" })).toMatchObject({ ok: false, reason: "not-found" });
		expect(deleteRedactionProfile({ cwd: ws, id: "x" })).toMatchObject({ ok: false, reason: "not-found" });
	});

	it("新建、重名自动编号、读取、编辑与删除", () => {
		const ws = makeWorkspace("crud");
		const audit = recordedAudit();
		const first = saveRedactionProfile({ cwd: ws, ...PROFILE }, { audit: audit.audit });
		expect(first).toMatchObject({ ok: true, updated: false });
		expect(first.profile.id).toBe("合同外发脱敏");
		expect(first.profile.customTerms).toEqual(["内部代号-绝密"]);
		const savedFile = JSON.parse(readFileSync(join(redactionProfilesDir(ws), "合同外发脱敏.json"), "utf8"));
		expect(savedFile).toMatchObject({ version: 1, name: "合同外发脱敏", categories: ["email", "phone"] });

		const second = saveRedactionProfile({ cwd: ws, ...PROFILE, description: "第二份" });
		expect(second.profile.id).toBe("合同外发脱敏-2");
		expect(second.profile.description).toBe("第二份");

		const listed = listRedactionProfiles({ cwd: ws });
		expect(listed.ok).toBe(true);
		expect(listed.profiles.map((item) => item.id).sort()).toEqual(["合同外发脱敏", "合同外发脱敏-2"]);

		const read = readRedactionProfile({ cwd: ws, id: "合同外发脱敏" });
		expect(read).toMatchObject({ ok: true, profile: { id: "合同外发脱敏", description: "隐藏联系方式" } });

		const edited = saveRedactionProfile(
			{ cwd: ws, id: "合同外发脱敏", ...PROFILE, description: "编辑后", categories: ["email"] },
			{ audit: audit.audit },
		);
		expect(edited).toMatchObject({ ok: true, updated: true });
		expect(edited.profile.description).toBe("编辑后");
		expect(edited.profile.categories).toEqual(["email"]);

		const deleted = deleteRedactionProfile({ cwd: ws, id: "合同外发脱敏" }, { audit: audit.audit });
		expect(deleted).toEqual({ ok: true, id: "合同外发脱敏" });
		expect(existsSync(join(redactionProfilesDir(ws), "合同外发脱敏.json"))).toBe(false);
		expect(readRedactionProfile({ cwd: ws, id: "合同外发脱敏" })).toMatchObject({ ok: false, reason: "not-found" });

		const auditText = JSON.stringify(audit.records);
		expect(auditText).toContain("脱敏方案保存：合同外发脱敏.json");
		expect(auditText).toContain("（更新）");
		expect(auditText).toContain("脱敏方案删除：合同外发脱敏.json");
		expect(auditText).not.toContain("内部代号-绝密");
	});

	it("校验失败与非法 id 拒绝保存", () => {
		const ws = makeWorkspace("invalid");
		expect(saveRedactionProfile({ cwd: ws, name: "", categories: ["email"] })).toMatchObject({
			ok: false,
			reason: "invalid-profile",
		});
		expect(saveRedactionProfile({ cwd: ws, name: "x", categories: ["bad"] })).toMatchObject({
			ok: false,
			reason: "invalid-category",
		});
		expect(saveRedactionProfile({ cwd: ws, id: "../逃", ...PROFILE })).toMatchObject({
			ok: false,
			reason: "invalid-id",
		});
		expect(saveRedactionProfile({ cwd: ws, id: "a/b", ...PROFILE })).toMatchObject({
			ok: false,
			reason: "invalid-id",
		});
		expect(deleteRedactionProfile({ cwd: ws, id: "a/b" })).toMatchObject({ ok: false, reason: "invalid-id" });
	});
});

describe("坏文件、越界与符号链接", () => {
	it("坏 JSON / 非法方案 / 非法文件名进 unloaded，不拖垮其余方案", () => {
		const ws = makeWorkspace("unloaded");
		const dir = redactionProfilesDir(ws);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "good.json"), JSON.stringify({ version: 1, name: "好方案", categories: ["email"] }));
		writeFileSync(join(dir, "bad-json.json"), "{ nope");
		writeFileSync(join(dir, "bad-profile.json"), JSON.stringify({ name: "x", categories: [] }));
		writeFileSync(join(dir, "bad.name.json"), JSON.stringify({ name: "x", categories: ["email"] }));
		const listed = listRedactionProfiles({ cwd: ws });
		expect(listed.ok).toBe(true);
		expect(listed.profiles.map((item) => item.id)).toEqual(["good"]);
		expect(listed.unloaded.map((item) => item.fileName).sort()).toEqual([
			"bad-json.json",
			"bad-profile.json",
			"bad.name.json",
		]);
		expect(listed.unloaded.find((item) => item.fileName === "bad-profile.json").reason).toBe("empty-profile");
	});

	it("目标文件 / 目录为符号链接时拒绝", () => {
		const ws = makeWorkspace("symlink-file");
		const outside = makeWorkspace("symlink-outside");
		writeFileSync(join(outside, "secret.json"), JSON.stringify({ name: "外部", categories: ["email"] }));
		const dir = redactionProfilesDir(ws);
		mkdirSync(dir, { recursive: true });
		symlinkSync(join(outside, "secret.json"), join(dir, "link.json"));
		const listed = listRedactionProfiles({ cwd: ws });
		expect(listed.profiles).toEqual([]);
		expect(listed.unloaded[0]).toMatchObject({ fileName: "link.json", reason: "symlink" });

		const ws2 = makeWorkspace("symlink-dir");
		symlinkSync(outside, join(ws2, ".zerowork"));
		expect(inspectRedactionStore(ws2)).toMatchObject({ ok: false, reason: REDACTION_PROFILE_STORE_REASONS.SYMLINK });
		expect(listRedactionProfiles({ cwd: ws2 })).toMatchObject({ ok: false, reason: "symlink" });
		expect(lstatSync(join(ws2, ".zerowork")).isSymbolicLink()).toBe(true);
	});

	it("非目录的工作区或非法入参返回可读失败", () => {
		expect(listRedactionProfiles(null)).toMatchObject({ ok: false, reason: "invalid-request" });
		expect(listRedactionProfiles({ cwd: "" })).toMatchObject({ ok: false, reason: "invalid-workspace" });
		const file = join(ROOT, "not-a-dir.txt");
		writeFileSync(file, "x");
		expect(inspectRedactionStore(file)).toMatchObject({ ok: false, reason: "invalid-workspace" });
	});
});
