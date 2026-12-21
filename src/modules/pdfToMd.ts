/* eslint-disable @typescript-eslint/ban-ts-comment, no-empty */
// @ts-nocheck
import { config } from "../../package.json";
import { getPref, setPref } from "../utils/prefs";
import { renderMarkdownToHTML, renderMarkdownZipToHTML } from "./renderHtml";

export type OutputFormat = "markdown" | "html";

type ZoteroWindow = _ZoteroTypes.MainWindow & {
  ZoteroPane: _ZoteroTypes.ZoteroPane;
  fetch: typeof fetch;
  AbortController?: typeof AbortController;
  Blob: typeof Blob;
  File?: typeof File;
  setTimeout: Window["setTimeout"];
  clearTimeout: Window["clearTimeout"];
};

type ConvertOptions = {
  interactive: boolean;
  outputFormat: OutputFormat;
  /** Per-run tier override (re-parse picker). */
  tier?: string;
  /** Re-parse mode: replace existing conversion outputs. */
  replaceExisting?: boolean;
  /** Pre-collected jobs (re-parse), skipping collection prompts. */
  presetJobs?: ConversionJob[];
};

type Candidate = {
  att: Zotero.Item;
  parent: Zotero.Item | null;
  sourceItem: Zotero.Item;
};

export type ConversionJob = {
  att: Zotero.Item;
  parent: Zotero.Item | null;
  path: string;
  pdfName: string;
  outputName: string;
  outputFormat: OutputFormat;
  contentType: "text/markdown" | "text/html";
  dataId: string;
  progressKey: string;
  finished: boolean;
  saved: boolean;
  errMsg: string;
  /** Effective MinerU parse tier for local API jobs. */
  tier?: string;
  /** Existing converted attachment to remove before re-import (re-parse). */
  overwriteOf?: Zotero.Item | null;
};

type StatusBox = {
  win: ZoteroWindow;
  el: HTMLElement;
  timer: number | null;
};

type ProgressState = {
  headline: string;
  note: string;
  rows: Map<string, { text: string; kind?: "done" | "error" }>;
  total: number;
  done: number;
  queued: number;
  current: string;
  currentStatus: string;
  active: boolean;
  minimized: boolean;
};

const HTML_NS = "http://www.w3.org/1999/xhtml";
const API_BASE = "https://mineru.net/api/v4";
const AGENT_BASE = "https://mineru.net/api/v1/agent";
const BATCH_LIMIT = 50;
const POLL_INTERVAL = 5000;
const POLL_TIMEOUT = 45 * 60 * 1000;
const LIGHT_POLL_INTERVAL = 4000;
const LIGHT_POLL_TIMEOUT = 15 * 60 * 1000;
const LOCAL_API_TIMEOUT = 600000;
const LOCAL_ROUTER_TIMEOUT = 900000;
const LOCAL_ROUTER_POLL = 5000;
const ATTACHMENT_TAG = "#PDF2MD";
const PARENT_TAG = "#PDF2MD-Converted";
const PARSE_TIERS = ["flash", "basic", "standard", "advanced"];
// MinerU's default tier-selection order when a tier is omitted.
const TIER_DEFAULT_ORDER = ["standard", "basic", "flash", "advanced"];

export class PDFToMarkdownService {
  private busy = false;
  private chain = Promise.resolve();
  private notifierID: string | null = null;
  private autoQueue = new Set<number>();
  private autoScheduled = false;
  private status: StatusBox | null = null;
  private queueTotal = 0;
  private queueDone = 0;
  private enqueuedSignatures = new Set<string>();
  private serverTiers: string[] | null = null;
  private serverTiersUrl = "";
  private progressState: ProgressState = {
    headline: "",
    note: "",
    rows: new Map(),
    total: 0,
    done: 0,
    queued: 0,
    current: "",
    currentStatus: "",
    active: false,
    minimized: false,
  };

  init(): void {
    this.notifierID = Zotero.Notifier.registerObserver(
      {
        notify: (event: string, type: string, ids: Array<number | string>) => {
          this.onNotify(event, type, ids).catch((e) =>
            this.log(`Notifier error: ${this.errorMessage(e)}`),
          );
        },
      },
      ["item"],
      config.addonRef,
    );
  }

  shutdown(): void {
    if (this.notifierID) {
      Zotero.Notifier.unregisterObserver(this.notifierID);
      this.notifierID = null;
    }
    this.removeFromAllWindows();
    this.clearProgressState();
  }

  registerPrefs(): void {
    Zotero.PreferencePanes.register({
      pluginID: config.addonID,
      src: rootURI + "content/preferences.xhtml",
      label: "PDF to Markdown",
      image: `chrome://${config.addonRef}/content/icons/pdf-to-md-zotero-icon2.svg`,
    });
  }

  addToAllWindows(): void {
    for (const win of Zotero.getMainWindows()) {
      this.addToWindow(win as ZoteroWindow);
    }
  }

  addToWindow(win: ZoteroWindow): void {
    const doc = win.document;
    const itemmenu = doc.getElementById("zotero-itemmenu");
    if (!itemmenu || doc.getElementById(`${config.addonRef}-menu`)) return;

    const parent = doc.createXULElement("menu");
    parent.id = `${config.addonRef}-menu`;
    parent.setAttribute("label", "PDF to Markdown");
    parent.setAttribute("class", "menu-iconic");
    parent.style.setProperty(
      "list-style-image",
      `url("chrome://${config.addonRef}/content/icons/pdf-to-md-zotero-icon2.svg")`,
    );

    const popup = doc.createXULElement("menupopup");
    parent.appendChild(popup);
    itemmenu.appendChild(parent);

    const updateVisibility = () => {
      const items = this.getSelectedItems(win);
      parent.hidden =
        !this.hasProcessableSelection(items) && !this.hasDisplayableProgress();
    };
    itemmenu.addEventListener("popupshowing", updateVisibility);

    const add = (id: string, label: string, fn: () => Promise<void>) => {
      const mi = doc.createXULElement("menuitem");
      mi.id = `${config.addonRef}-${id}`;
      mi.setAttribute("label", label);
      mi.addEventListener("command", () => {
        fn().catch((e) => {
          this.log(`Error: ${this.errorMessage(e)}\n${e?.stack || ""}`);
          win.alert(`PDF2MD: ${this.errorMessage(e)}`);
        });
      });
      popup.appendChild(mi);
      return mi;
    };

    popup.addEventListener("popupshowing", updateVisibility);

    const progressItem = add("show-progress", "显示当前进度", async () => {
      this.showCurrentProgress();
    });
    const separator = doc.createXULElement("menuseparator");
    popup.appendChild(separator);
    popup.addEventListener("popupshowing", () => {
      progressItem.disabled = !this.hasDisplayableProgress();
    });

    add("convert-md", "转换为 Markdown (MinerU)", () =>
      this.convertSelectedItems(win, "markdown"),
    );
    add("convert-html", "转换为 HTML (MinerU)", () =>
      this.convertSelectedItems(win, "html"),
    );
    const reparseItem = add("reparse", "重新解析…", () =>
      this.reparseSelectedItems(win),
    );
    popup.addEventListener("popupshowing", () => {
      reparseItem.disabled = !this.hasReparseCandidate(
        this.getSelectedItems(win),
      );
    });
    add("export", "导出附件", () => this.exportSelected(win, false));
    add("export-to", "导出附件到…", () => this.exportSelected(win, true));

    if (this.hasDisplayableProgress()) this.renderProgressUI();
  }

  removeFromAllWindows(): void {
    for (const win of Zotero.getMainWindows()) {
      this.removeFromWindow(win as ZoteroWindow);
    }
  }

  removeFromWindow(win: ZoteroWindow): void {
    win.document.getElementById(`${config.addonRef}-menu`)?.remove();
    win.document.getElementById(`${config.addonRef}-status`)?.remove();
    for (const toast of win.document.querySelectorAll(
      `.${config.addonRef}-toast`,
    )) {
      toast.remove();
    }
    if (this.status?.win === win) this.status = null;
  }

  onPrefsLoad(win: Window): void {
    this.bindFolderPicker(win);
    this.bindLocalApiTest(win);
    this.refreshTierStatus(win);
  }

  async convertSelectedItems(
    win: ZoteroWindow,
    outputFormat: OutputFormat,
  ): Promise<void> {
    const items = this.getSelectedItems(win);
    if (!items.length) {
      win.alert("未选择条目。");
      return;
    }
    this.enqueueConvert(items, win, { interactive: true, outputFormat });
  }

  enqueueConvert(
    items: Zotero.Item[],
    win: ZoteroWindow | null,
    opts: ConvertOptions,
  ): Promise<void> {
    const signature = this.enqueueSignature(items, opts);
    if (this.enqueuedSignatures.has(signature)) {
      this.toast(["PDF2MD: 相同任务已在队列中"], 2000);
      return this.chain;
    }
    this.enqueuedSignatures.add(signature);
    const queued = this.busy || this.progressState.active;
    const estimatedJobs = this.estimateJobs(items);
    if (!queued && this.queueDone >= this.queueTotal) {
      this.queueTotal = 0;
      this.queueDone = 0;
    }
    if (queued) {
      this.queueTotal += estimatedJobs;
      this.statusTotal(this.queueTotal);
      this.toast(["PDF2MD: 已加入队列"], 2000);
    }
    this.chain = this.chain
      .then(async () => {
        try {
          await this.runConversion(items, win, opts);
        } finally {
          this.enqueuedSignatures.delete(signature);
        }
      })
      .catch((e) => {
        this.enqueuedSignatures.delete(signature);
        this.log(`Run error: ${this.errorMessage(e)}`);
      });
    return this.chain;
  }

  private async onNotify(
    event: string,
    type: string,
    ids: Array<number | string>,
  ): Promise<void> {
    if (event !== "add" || type !== "item" || !getPref("autoConvert")) return;
    for (const id of ids) {
      const item = Zotero.Items.get(Number(id));
      if (this.isPDFAttachment(item)) this.autoQueue.add(item.id);
    }
    if (!this.autoQueue.size || this.autoScheduled) return;
    this.autoScheduled = true;
    await Zotero.Promise.delay(15000);
    this.autoScheduled = false;
    if (!addon.data.alive) return;

    const items = Zotero.Items.get([...this.autoQueue]).filter(
      Boolean,
    ) as Zotero.Item[];
    this.autoQueue.clear();
    for (const item of items) {
      let waited = 0;
      while (!(await item.getFilePathAsync()) && waited < 60000) {
        await Zotero.Promise.delay(5000);
        waited += 5000;
      }
    }
    if (items.length) {
      this.enqueueConvert(items, Zotero.getMainWindow() as ZoteroWindow, {
        interactive: false,
        outputFormat: "markdown",
      });
    }
  }

  private async runConversion(
    items: Zotero.Item[],
    win: ZoteroWindow | null,
    {
      interactive,
      outputFormat,
      tier,
      replaceExisting,
      presetJobs,
    }: ConvertOptions,
  ): Promise<void> {
    if (!addon.data.alive) return;

    const useLocal = !!getPref("useLocalApi");
    let token = "";
    let light = false;
    if (!useLocal) {
      token = String(getPref("apiToken") || "").trim();
      token = token.replace(/^Bearer\s+/i, "");
      light = !token;
    }

    const { jobs, skipped } = presetJobs?.length
      ? { jobs: presetJobs, skipped: [] as string[] }
      : replaceExisting
        ? await this.collectReparseJobs(items)
        : await this.collectJobs(items, outputFormat);
    if (skipped.length) this.log(`Skipped:\n  ${skipped.join("\n  ")}`);
    if (!jobs.length) {
      if (interactive)
        this.toast(["PDF2MD: 没有可转换的 PDF", "详情见调试日志"]);
      return;
    }

    this.busy = true;
    try {
      const runLabel = replaceExisting
        ? "重新解析"
        : outputFormat.toUpperCase();
      this.queueTotal = Math.max(this.queueTotal, this.queueDone + jobs.length);
      this.statusShow(
        `PDF2MD ${runLabel} ${this.queueDone}/${this.queueTotal}`,
      );
      this.statusTotal(this.queueTotal);
      this.statusDone(this.queueDone);
      this.statusQueued(0);
      this.statusCurrent(jobs[0], "等待中");

      const notes: string[] = [];
      if (useLocal) {
        notes.push(`本地 API: ${String(getPref("localApiUrl") || "")}`);
        const supported = await this.detectServerTiers();
        const effectiveTier = this.resolveTier(tier, supported);
        for (const job of jobs) job.tier = effectiveTier;
        notes.push(
          `解析等级: ${effectiveTier}${
            supported?.length
              ? `（服务端支持: ${supported.join("/")}）`
              : "（未能检测服务端档位）"
          }`,
        );
      } else if (light) notes.push("轻量接口,未填写 Token (≤20 页)");
      if (skipped.length) notes.push(`已跳过 ${skipped.length} 个`);
      if (notes.length) this.statusNote(notes.join(" · "));

      let done = 0;
      const onFinish = () => {
        done++;
        this.queueDone++;
        this.statusDone(this.queueDone);
        this.statusQueued(0);
        this.statusHeadline(
          `PDF2MD ${runLabel} ${this.queueDone}/${this.queueTotal}`,
        );
      };

      if (useLocal) {
        const apiType = String(getPref("localApiType") || "api");
        if (apiType === "router") {
          const concurrency = this.getIntPref(
            "localRouterConcurrency",
            2,
            1,
            8,
          );
          await this.processLocalJobsConcurrent(jobs, concurrency, onFinish);
        } else {
          for (const job of jobs) {
            await this.processLocalJob(job);
            onFinish();
          }
        }
      } else if (light) {
        for (const job of jobs) {
          await this.processLight(job);
          onFinish();
        }
      } else {
        for (let i = 0; i < jobs.length; i += BATCH_LIMIT) {
          await this.processBatch(
            jobs.slice(i, i + BATCH_LIMIT),
            token,
            onFinish,
          );
        }
      }

      const ok = jobs.filter((j) => j.saved).length;
      const failed = jobs.length - ok;
      this.statusHeadline(
        `PDF2MD: 完成 ${this.queueDone}/${this.queueTotal}${failed ? `, 本批失败 ${failed} 个` : ""}`,
      );
    } catch (e) {
      this.log(`Conversion error: ${this.errorMessage(e)}\n${e?.stack || ""}`);
      this.statusHeadline("PDF2MD 出错");
      this.statusNote(this.short(this.errorMessage(e), 60));
      if (interactive && win) win.alert(`PDF2MD: ${this.errorMessage(e)}`);
    } finally {
      this.busy = false;
      this.statusClose(8000);
    }
  }

  private async collectJobs(
    items: Zotero.Item[],
    outputFormat: OutputFormat,
  ): Promise<{ jobs: ConversionJob[]; skipped: string[] }> {
    const candidates: Candidate[] = [];
    const seen = new Set<number>();
    const skipped: string[] = [];

    for (const item of items) {
      try {
        if (item.isAttachment()) {
          if (this.isPDFAttachment(item)) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              candidates.push({
                att: item,
                parent: item.parentItem || null,
                sourceItem: item,
              });
            }
          } else {
            skipped.push(`${this.label(item)}: 不是 PDF 附件`);
          }
        } else if (item.isRegularItem()) {
          const pdfAttachments = item
            .getAttachments()
            .map((id) => Zotero.Items.get(id))
            .filter((att) => this.isPDFAttachment(att));
          const selectedAttachments = this.pickPDFsForRegularItem(
            item,
            pdfAttachments,
            true,
          );
          for (const att of selectedAttachments) {
            if (!seen.has(att.id)) {
              seen.add(att.id);
              candidates.push({ att, parent: item, sourceItem: item });
            }
          }
          if (!pdfAttachments.length) {
            skipped.push(`${this.label(item)}: 没有 PDF 附件`);
          } else if (!selectedAttachments.length) {
            skipped.push(`${this.label(item)}: 已取消选择 PDF 附件`);
          }
        } else {
          skipped.push(`${this.label(item)}: 不可转换`);
        }
      } catch (e) {
        skipped.push(`${this.label(item)}: ${this.errorMessage(e)}`);
      }
    }

    const jobs: ConversionJob[] = [];
    for (const { att, parent, sourceItem } of candidates) {
      try {
        const path = await att.getFilePathAsync();
        if (!path) {
          skipped.push(`${this.label(sourceItem)}: PDF 不在本地磁盘`);
          continue;
        }
        const pdfName = PathUtils.filename(path);
        const siblingPDFCount = parent
          ? this.countParentPDFAttachments(parent)
          : 1;
        const outputName = this.outputName(
          parent,
          pdfName,
          siblingPDFCount > 1,
          outputFormat,
        );
        if (parent && this.hasOutputAttachment(parent, outputName)) {
          skipped.push(`${this.label(sourceItem)}: 已存在 ${outputName}`);
          continue;
        }
        jobs.push({
          att,
          parent,
          path,
          pdfName,
          outputName,
          outputFormat,
          contentType: outputFormat === "html" ? "text/html" : "text/markdown",
          dataId: `L${att.libraryID}-${att.key || att.id}`,
          progressKey: `${att.libraryID}-${att.id}-${outputFormat}`,
          finished: false,
          saved: false,
          errMsg: "",
        });
      } catch (e) {
        skipped.push(`${this.label(sourceItem)}: ${this.errorMessage(e)}`);
      }
    }
    return { jobs, skipped };
  }

  private pickPDFsForRegularItem(
    item: Zotero.Item,
    attachments: Zotero.Item[],
    shouldPrompt: boolean,
  ): Zotero.Item[] {
    if (attachments.length <= 1 || !shouldPrompt) return attachments;
    const win = Zotero.getMainWindow() as ZoteroWindow | null;
    if (!win) return attachments;
    const labels = attachments.map((att, index) => {
      const filename = String(att.attachmentFilename || "").trim();
      const title = String(att.getField("title") || "").trim();
      return `${index + 1}. ${filename || title || this.label(att)}`;
    });
    const selected = { value: 0 };
    const ok = Services.prompt.select(
      win,
      "选择要解析的 PDF",
      `${this.label(item)} 包含多个 PDF,请选择一个:`,
      labels,
      selected,
    );
    return ok ? [attachments[selected.value]] : [];
  }

  private async processBatch(
    jobs: ConversionJob[],
    token: string,
    onFinish: () => void,
  ): Promise<void> {
    const body = {
      files: jobs.map((j) => ({
        name: `${j.dataId}.pdf`,
        data_id: j.dataId,
        is_ocr: !!getPref("isOcr"),
      })),
      model_version: String(getPref("modelVersion") || "vlm"),
      language: String(getPref("language") || "ch").trim() || "ch",
      enable_formula: !!getPref("enableFormula"),
      enable_table: !!getPref("enableTable"),
      layout_model: "doclayout_yolo",
    };
    const data = await this.api(
      "POST",
      `${API_BASE}/file-urls/batch`,
      body,
      token,
    );
    const batchId = data.batch_id;
    const urls = data.file_urls || [];
    if (urls.length !== jobs.length) {
      throw new Error(
        `got ${urls.length} upload URLs for ${jobs.length} files`,
      );
    }

    for (let i = 0; i < jobs.length; i++) {
      const job = jobs[i];
      this.setLine(job, "上传中");
      const bytes = await IOUtils.read(job.path);
      const resp = await this.fetch(urls[i], { method: "PUT", body: bytes });
      if (!resp.ok) throw new Error(`upload failed (HTTP ${resp.status})`);
      this.setLine(job, "排队中");
    }

    const byDataId = new Map(jobs.map((j) => [j.dataId, j]));
    const start = Date.now();
    while (addon.data.alive) {
      if (Date.now() - start > POLL_TIMEOUT) {
        throw new Error(`timed out (batch ${batchId})`);
      }
      await Zotero.Promise.delay(POLL_INTERVAL);
      let result: any;
      try {
        result = await this.api(
          "GET",
          `${API_BASE}/extract-results/batch/${batchId}`,
          null,
          token,
        );
      } catch (e) {
        this.log(`Poll error (retrying): ${this.errorMessage(e)}`);
        continue;
      }
      for (const r of result.extract_result || []) {
        const job = byDataId.get(r.data_id);
        if (!job || job.finished) continue;
        if (r.state === "failed") {
          job.finished = true;
          job.errMsg = r.err_msg || "解析失败";
          this.setLine(job, this.short(job.errMsg, 40), "error");
          onFinish();
        } else if (r.state === "done") {
          job.finished = true;
          this.setLine(job, "保存中");
          try {
            await this.saveZipResult(job, r.full_zip_url);
            job.saved = true;
            this.setLine(job, "完成", "done");
          } catch (e) {
            job.errMsg = this.errorMessage(e);
            this.setLine(job, this.short(job.errMsg, 40), "error");
          }
          onFinish();
        } else {
          this.setLine(job, this.stateText(r));
        }
      }
      if (!jobs.some((j) => !j.finished)) break;
    }
  }

  private async processLight(job: ConversionJob): Promise<void> {
    try {
      this.setLine(job, "提交中");
      const bytes = await IOUtils.read(job.path);
      const win = this.mainWindow();
      const formData = new win.FormData();
      const blob = new win.Blob([bytes], { type: "application/pdf" });
      if (win.File) {
        formData.append(
          "file",
          new win.File([blob], job.pdfName, { type: "application/pdf" }),
        );
      } else {
        formData.append("file", blob, job.pdfName);
      }
      formData.append("parse_method", getPref("isOcr") ? "ocr" : "auto");
      formData.append("enable_formula", String(!!getPref("enableFormula")));
      formData.append("enable_table", String(!!getPref("enableTable")));
      formData.append("language", String(getPref("language") || "ch"));

      const submit = await this.fetch(`${AGENT_BASE}/file_parse`, {
        method: "POST",
        body: formData,
      });
      if (!submit.ok) throw new Error(`light API HTTP ${submit.status}`);
      const data = await submit.json();
      const batchId = data?.data?.batch_id || data?.batch_id;
      if (!batchId) throw new Error("light API returned no batch_id");

      const start = Date.now();
      while (addon.data.alive) {
        if (Date.now() - start > LIGHT_POLL_TIMEOUT) {
          throw new Error("light API timed out");
        }
        await Zotero.Promise.delay(LIGHT_POLL_INTERVAL);
        const resp = await this.fetch(
          `${AGENT_BASE}/extract-results/${batchId}`,
        );
        if (!resp.ok) continue;
        const json = await resp.json();
        const r = json?.data || json;
        if (r.state === "failed") throw new Error(r.err_msg || "解析失败");
        if (r.state === "done") {
          this.setLine(job, "保存中");
          await this.saveLightResult(job, r.markdown_url);
          job.saved = true;
          this.setLine(job, "完成", "done");
          break;
        }
        this.setLine(job, this.stateText(r));
      }
    } catch (e) {
      job.errMsg = this.errorMessage(e);
      this.setLine(job, this.short(job.errMsg, 40), "error");
    } finally {
      job.finished = true;
    }
  }

  private async processLocalJob(job: ConversionJob): Promise<void> {
    if (String(getPref("localApiType") || "api") === "router") {
      await this.processLocalRouter(job);
    } else {
      await this.processLocalApi(job);
    }
  }

  private async processLocalJobsConcurrent(
    jobs: ConversionJob[],
    limit: number,
    onFinish: () => void,
  ): Promise<void> {
    let next = 0;
    const workerCount = Math.min(Math.max(1, limit || 1), jobs.length);
    const worker = async () => {
      while (addon.data.alive) {
        const job = jobs[next++];
        if (!job) return;
        await this.processLocalRouter(job);
        onFinish();
      }
    };
    await Promise.all(Array.from({ length: workerCount }, () => worker()));
  }

  private async processLocalApi(job: ConversionJob): Promise<void> {
    await this.processLocalV1(job, LOCAL_API_TIMEOUT);
  }

  private async processLocalRouter(job: ConversionJob): Promise<void> {
    await this.processLocalV1(job, LOCAL_ROUTER_TIMEOUT);
  }

  private async processLocalV1(
    job: ConversionJob,
    pollTimeout: number,
  ): Promise<void> {
    // MinerU 4.1+ Tasks API, with legacy 4.0.x fallback.
    try {
      this.setLine(job, "上传中");
      const apiUrl = this.localApiUrl();
      const auth = this.localApiHeaders();
      const bytes = await IOUtils.read(job.path);
      const tier = this.jobTier(job);
      const submit = await this.fetchWithTimeout(
        `${apiUrl}/v1/tasks`,
        {
          method: "POST",
          headers: { ...auth, "Content-Type": "application/json" },
          body: JSON.stringify({
            files: [
              {
                file_name: job.pdfName,
                bytes: bytes.length,
                sha256sum: this.sha256Hex(bytes),
              },
            ],
            tier,
            output_formats: ["default"],
          }),
        },
        60000,
      );
      // No file has been uploaded at this point. An unsupported route can
      // safely use the original 4.0.x workflow.
      if (submit.status === 404 || submit.status === 405) {
        return await this.processLocalV1Legacy(job, pollTimeout);
      }
      const readJSON = async (resp: Response) => {
        let data: any;
        try {
          data = await resp.json();
        } catch {
          throw new Error(`MinerU HTTP ${resp.status}: invalid JSON`);
        }
        if (!resp.ok) {
          const detail =
            data?.error?.message ||
            data?.detail?.message ||
            data?.message ||
            data?.error?.code ||
            data?.detail;
          throw new Error(
            `MinerU HTTP ${resp.status}${
              detail
                ? `: ${
                    typeof detail === "string" ? detail : JSON.stringify(detail)
                  }`
                : ""
            }`,
          );
        }
        return data;
      };
      const checkedURL = (value: string) => {
        if (typeof value !== "string" || !value)
          throw new Error("MinerU returned no transfer URL");
        const target = new URL(value, `${apiUrl}/`);
        const same = target.origin === new URL(apiUrl).origin;
        if (
          target.username ||
          target.password ||
          target.hash ||
          (!same && target.protocol !== "https:")
        ) {
          throw new Error("MinerU returned an unsafe transfer URL");
        }
        return { url: target.href, headers: same ? auth : {} };
      };
      let result: any = await readJSON(submit);
      const taskId = result?.task_id;
      const file = result?.files?.[0];
      const fileId = file?.file_id;
      if (!taskId || !fileId || result.files.length !== 1)
        throw new Error("MinerU returned an invalid task receipt");
      let uploaded = false;
      const uploadBytes = async (row: any) => {
        if (uploaded || !row?.upload?.url) return;
        const target = checkedURL(row.upload.url);
        const headers = Object.fromEntries(
          Object.entries(row.upload.headers || {}).filter(
            ([k]) =>
              !/^(authorization|cookie|host|proxy-authorization|content-length)$/i.test(
                k,
              ),
          ),
        );
        const uploadResp = await this.fetchWithTimeout(
          target.url,
          {
            method: "PUT",
            headers: { ...headers, ...target.headers },
            body: bytes,
            redirect: "error",
          },
          600000,
        );
        if (!uploadResp.ok) await readJSON(uploadResp);
        uploaded = true;
      };
      await uploadBytes(file);
      this.setLine(job, "排队中");
      const start = Date.now();
      let parsed: any;
      while (true) {
        if (!addon.data.alive) throw new Error("插件已停止");
        parsed = result?.files?.find((row: any) => row.file_id === fileId);
        if (!parsed)
          throw new Error("MinerU task response missing submitted file");
        if (parsed.status === "completed") break;
        if (
          ["failed", "canceled", "cancelled"].includes(parsed.status) ||
          ["failed", "canceled", "cancelled", "partial", "completed"].includes(
            result.status,
          )
        ) {
          const err = parsed.error || result.error;
          throw new Error(
            [err?.code, err?.message].filter(Boolean).join(": ") ||
              `MinerU task ${parsed.status || result.status}`,
          );
        }
        if (Date.now() - start > pollTimeout)
          throw new Error(`MinerU Tasks API timed out (task_id: ${taskId})`);
        if (parsed.status === "waiting-file" && !uploaded) {
          // The server may hand out the upload URL later; keep polling.
          await uploadBytes(parsed);
          this.setLine(job, uploaded ? "排队中" : "等待上传");
        } else {
          this.setLine(job, parsed.status === "running" ? "解析中" : "排队中");
        }
        await Zotero.Promise.delay(5000);
        result = await readJSON(
          await this.fetchWithTimeout(
            `${apiUrl}/v1/tasks/${encodeURIComponent(taskId)}`,
            { method: "GET", headers: auth },
            60000,
          ),
        );
      }
      this.setLine(job, "保存中");
      const target = checkedURL(parsed.result_url);
      const resp = await this.fetchWithTimeout(
        target.url,
        { method: "GET", headers: target.headers, redirect: "error" },
        600000,
      );
      if (!resp.ok) throw new Error(`MinerU result ZIP HTTP ${resp.status}`);
      if (this.responseLooksLikeJSON(resp))
        throw new Error("MinerU returned JSON, expected ZIP");
      await this.saveLocalZipResult(job, resp);
      job.saved = true;
      this.setLine(job, "完成", "done");
    } catch (e) {
      job.errMsg = this.errorMessage(e);
      this.setLine(job, this.short(job.errMsg, 40), "error");
    } finally {
      job.finished = true;
    }
  }

  private async processLocalV1Legacy(
    job: ConversionJob,
    pollTimeout: number,
  ): Promise<void> {
    try {
      this.setLine(job, "上传中");
      const apiUrl = this.localApiUrl();
      const bytes = await IOUtils.read(job.path);
      const auth = this.localApiHeaders();
      const upload = await this.localV1JSON(`${apiUrl}/v1/uploads`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          filename: job.pdfName,
          bytes: bytes.length,
          mime_type: "application/pdf",
          purpose: "parse",
          sha256sum: this.sha256Hex(bytes),
        }),
      });
      let fileId = upload?.file?.id;
      if (upload.status === "pending") {
        const uploadUrl = new URL(upload.upload_url, `${apiUrl}/`).href;
        const sameOrigin = new URL(uploadUrl).origin === new URL(apiUrl).origin;
        const uploadResp = await this.fetchWithTimeout(
          uploadUrl,
          {
            method: upload.upload_method || "PUT",
            headers: {
              ...(upload.upload_headers || {}),
              ...(sameOrigin ? auth : {}),
            },
            body: bytes,
          },
          LOCAL_API_TIMEOUT,
        );
        if (!uploadResp.ok)
          throw new Error(`upload bytes HTTP ${uploadResp.status}`);
        const completed = await this.localV1JSON(
          `${apiUrl}/v1/uploads/${encodeURIComponent(upload.id)}/complete`,
          {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            body: "{}",
          },
        );
        fileId = completed?.file?.id;
      }
      if (!fileId) throw new Error("upload returned no file id");

      const submitted = await this.localV1JSON(`${apiUrl}/v1/parse/jobs`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({
          files: [{ source: { type: "file_id", file_id: fileId } }],
          tier: this.jobTier(job),
          output_formats: ["zip"],
        }),
      });
      const taskId = submitted?.job_id;
      if (!taskId) throw new Error("V1 API returned no job_id");
      this.setLine(job, "排队中");

      const start = Date.now();
      let result = submitted;
      while (addon.data.alive) {
        const status = String(result?.status || "").toLowerCase();
        if (["completed", "partial", "failed", "canceled"].includes(status))
          break;
        if (Date.now() - start > pollTimeout) {
          throw new Error(`V1 API timed out (job_id: ${taskId})`);
        }
        await Zotero.Promise.delay(LOCAL_ROUTER_POLL);
        result = await this.localV1JSON(
          `${apiUrl}/v1/parse/jobs/${encodeURIComponent(taskId)}`,
          { method: "GET", headers: auth },
        );
        this.setLine(job, result?.status === "running" ? "解析中" : "排队中");
      }
      if (!addon.data.alive) throw new Error("插件已停止");
      const parsed = result?.files?.[0];
      if (parsed?.status !== "completed") {
        throw new Error(
          parsed?.error?.message || `V1 API job ${result?.status || "unknown"}`,
        );
      }
      const zipId = parsed?.output_files?.zip?.file_id;
      if (!zipId) throw new Error("V1 API returned no ZIP artifact");
      this.setLine(job, "保存中");
      const resultResp = await this.fetchWithTimeout(
        `${apiUrl}/v1/files/${encodeURIComponent(zipId)}/content`,
        { method: "GET", headers: auth },
        LOCAL_API_TIMEOUT,
      );
      if (!resultResp.ok)
        throw new Error(`V1 API ZIP HTTP ${resultResp.status}`);
      if (this.responseLooksLikeJSON(resultResp)) {
        throw new Error("V1 API returned JSON, expected ZIP");
      }
      await this.saveLocalZipResult(job, resultResp);
      job.saved = true;
      this.setLine(job, "完成", "done");
    } catch (e) {
      job.errMsg = this.errorMessage(e);
      this.setLine(job, this.short(job.errMsg, 40), "error");
    } finally {
      job.finished = true;
    }
  }

  private async saveZipResult(
    job: ConversionJob,
    zipUrl: string,
  ): Promise<void> {
    if (!zipUrl) throw new Error("no result zip URL");
    const tmpDir = this.jobTmpDir(job);
    await IOUtils.makeDirectory(tmpDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const zipPath = PathUtils.join(tmpDir, "result.zip");
    const outputPath = PathUtils.join(tmpDir, job.outputName);
    const imagesDir = PathUtils.join(tmpDir, "images");
    await IOUtils.makeDirectory(imagesDir, {
      createAncestors: true,
      ignoreExisting: true,
    });

    const resp = await this.fetch(zipUrl, { method: "GET" });
    if (!resp.ok)
      throw new Error(`result download failed (HTTP ${resp.status})`);
    await IOUtils.write(zipPath, new Uint8Array(await resp.arrayBuffer()));

    if (job.outputFormat === "html") {
      await this.saveHTMLFromZip(job, zipPath, outputPath, tmpDir);
    } else {
      await this.extractMarkdownFromZip(zipPath, outputPath, imagesDir);
      const hasImages = (await this.countFiles(imagesDir)) > 0;
      const att = await this.importAttachment(job, outputPath, tmpDir, false);
      if (hasImages) {
        const copied = await this.copyCompanionImages(att, imagesDir);
        this.log(`${job.pdfName}: copied ${copied} image(s) from token result`);
      }
      await this.removeTemp(tmpDir);
    }
  }

  private async saveLightResult(
    job: ConversionJob,
    markdownUrl: string,
  ): Promise<void> {
    if (!markdownUrl) throw new Error("no markdown URL");
    const tmpDir = this.jobTmpDir(job);
    await IOUtils.makeDirectory(tmpDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const outputPath = PathUtils.join(tmpDir, job.outputName);
    const resp = await this.fetch(markdownUrl, { method: "GET" });
    if (!resp.ok)
      throw new Error(`result download failed (HTTP ${resp.status})`);
    const markdown = await resp.text();
    if (job.outputFormat === "html") {
      await IOUtils.writeUTF8(
        outputPath,
        renderMarkdownToHTML(markdown, job.outputName.replace(/\.html$/i, "")),
      );
    } else {
      await IOUtils.writeUTF8(outputPath, markdown);
    }
    await this.importAttachment(job, outputPath, tmpDir);
  }

  private async saveLocalZipResult(
    job: ConversionJob,
    resp: Response,
  ): Promise<void> {
    const tmpDir = this.jobTmpDir(job);
    await IOUtils.makeDirectory(tmpDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    const zipPath = PathUtils.join(tmpDir, "result.zip");
    const outputPath = PathUtils.join(tmpDir, job.outputName);
    const imagesDir = PathUtils.join(tmpDir, "images");
    await IOUtils.makeDirectory(imagesDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await IOUtils.write(zipPath, new Uint8Array(await resp.arrayBuffer()));

    if (job.outputFormat === "html") {
      await this.saveHTMLFromZip(job, zipPath, outputPath, tmpDir);
      return;
    }

    await this.extractMarkdownFromZip(zipPath, outputPath, imagesDir);
    const hasImages = (await this.countFiles(imagesDir)) > 0;
    const att = await this.importAttachment(job, outputPath, tmpDir, false);
    if (hasImages) {
      const copied = await this.copyCompanionImages(att, imagesDir);
      this.log(`${job.pdfName}: copied ${copied} image(s)`);
    }
    await this.removeTemp(tmpDir);
  }

  private async saveHTMLFromZip(
    job: ConversionJob,
    zipPath: string,
    htmlPath: string,
    tmpDir: string,
  ): Promise<void> {
    try {
      const html = await renderMarkdownZipToHTML(
        zipPath,
        job.outputName.replace(/\.html$/i, ""),
      );
      await IOUtils.writeUTF8(htmlPath, html);
    } catch (e) {
      this.log(
        `Markdown-first HTML generation failed: ${this.errorMessage(e)}`,
      );
      await this.extractHTMLFromZip(zipPath, htmlPath);
    }
    await this.importAttachment(job, htmlPath, tmpDir);
  }

  private async extractMarkdownFromZip(
    zipPath: string,
    mdPath: string,
    imagesDir?: string,
  ): Promise<void> {
    const zr = Components.classes[
      "@mozilla.org/libjar/zip-reader;1"
    ].createInstance(Components.interfaces.nsIZipReader);
    zr.open(Zotero.File.pathToFile(zipPath));
    try {
      let mdEntry = "";
      const imageEntries: string[] = [];
      const entries = zr.findEntries("*");
      while (entries.hasMore()) {
        const entry = entries.getNext();
        const normalized = String(entry).replace(/\\/g, "/");
        if (this.isZipImageEntry(normalized)) imageEntries.push(entry);
        if (!normalized.toLowerCase().endsWith(".md")) continue;
        if (
          !mdEntry ||
          normalized.endsWith("/paper.md") ||
          normalized.endsWith("/full.md")
        ) {
          mdEntry = entry;
        }
      }
      if (!mdEntry) throw new Error("markdown not in result zip");
      zr.extract(mdEntry, Zotero.File.pathToFile(mdPath));

      if (imagesDir) {
        for (const entry of imageEntries) {
          const rel = this.zipImageRelativePath(entry);
          if (!rel) continue;
          const dest = PathUtils.join(imagesDir, ...rel.split("/"));
          await IOUtils.makeDirectory(PathUtils.parent(dest), {
            createAncestors: true,
            ignoreExisting: true,
          });
          try {
            zr.extract(entry, Zotero.File.pathToFile(dest));
          } catch (e) {
            this.log(`Image extract skipped: ${this.errorMessage(e)}`);
          }
        }
      }
    } finally {
      zr.close();
    }
  }

  private async extractHTMLFromZip(
    zipPath: string,
    htmlPath: string,
  ): Promise<void> {
    const zr = Components.classes[
      "@mozilla.org/libjar/zip-reader;1"
    ].createInstance(Components.interfaces.nsIZipReader);
    zr.open(Zotero.File.pathToFile(zipPath));
    try {
      const htmlEntries: string[] = [];
      const entries = zr.findEntries("*");
      while (entries.hasMore()) {
        const entry = entries.getNext();
        if (/\.html?$/i.test(String(entry))) htmlEntries.push(entry);
      }
      if (!htmlEntries.length) throw new Error("HTML not in result zip");
      const selected =
        htmlEntries.find((e) => /(^|\/)(main|full)\.html?$/i.test(e)) ||
        htmlEntries[0];
      zr.extract(selected, Zotero.File.pathToFile(htmlPath));
    } finally {
      zr.close();
    }
  }

  private async importAttachment(
    job: ConversionJob,
    filePath: string,
    tmpDir: string,
    cleanup = true,
  ): Promise<Zotero.Item> {
    if (job.overwriteOf) {
      await this.removePreviousOutput(job);
    }
    const options: Record<string, any> = {
      file: filePath,
      contentType: job.contentType,
      charset: "utf-8",
      title: job.outputName,
    };
    if (job.parent) {
      options.parentItemID = job.parent.id;
    } else {
      options.libraryID = job.att.libraryID;
      const cols = job.att.getCollections();
      if (cols.length) options.collections = cols;
    }
    const att = await (Zotero.Attachments as any).importFromFile(options);
    await this.tagConversionResult(att, job.parent);
    if (cleanup) await this.removeTemp(tmpDir);
    return att;
  }

  private async tagConversionResult(
    attachment: Zotero.Item,
    parentItem: Zotero.Item | null,
  ): Promise<void> {
    try {
      attachment.addTag(ATTACHMENT_TAG, 0);
      await attachment.saveTx();
      if (parentItem) {
        parentItem.addTag(PARENT_TAG, 0);
        await parentItem.saveTx();
      }
    } catch (e) {
      this.log(`Tagging converted item failed: ${this.errorMessage(e)}`);
    }
  }

  async exportSelected(win: ZoteroWindow, alwaysAsk: boolean): Promise<void> {
    const items = this.getSelectedItems(win);
    if (!items.length) {
      win.alert("未选择条目。");
      return;
    }

    const atts: Zotero.Item[] = [];
    const seen = new Set<number>();
    const push = (a?: Zotero.Item | false) => {
      if (a && a.isAttachment() && !seen.has(a.id)) {
        seen.add(a.id);
        atts.push(a);
      }
    };
    for (const item of items) {
      if (item.isAttachment()) push(item);
      else if (item.isRegularItem()) {
        for (const id of item.getAttachments()) push(Zotero.Items.get(id));
      }
    }

    const files: Array<{ att: Zotero.Item; path: string; type: string }> = [];
    let missing = 0;
    for (const att of atts) {
      try {
        const path = await att.getFilePathAsync();
        if (path) {
          const name = PathUtils.filename(path);
          const dot = name.lastIndexOf(".");
          files.push({
            att,
            path,
            type: dot > 0 ? name.slice(dot + 1).toLowerCase() : "other",
          });
        } else {
          missing++;
        }
      } catch {
        missing++;
      }
    }
    if (!files.length) {
      win.alert("没有可导出的本地附件文件。");
      return;
    }

    const chosen = this.chooseExportFiles(win, files);
    if (!chosen) return;

    let dir = String(getPref("exportDir") || "").trim();
    let needAsk = alwaysAsk || !dir;
    if (!needAsk && !(await IOUtils.exists(dir))) needAsk = true;
    if (needAsk) {
      dir = await this.pickFolder(win, dir);
      if (!dir) return;
    }

    const perItem = !!getPref("exportPerItem");
    let copied = 0;
    const errors: string[] = [];
    for (const { att, path, type } of chosen) {
      try {
        let destDir = dir;
        if (perItem) {
          const parent = att.parentItem;
          destDir = PathUtils.join(
            dir,
            this.sanitize(parent ? parent.getDisplayTitle() : "无父条目"),
          );
          await IOUtils.makeDirectory(destDir, {
            ignoreExisting: true,
            createAncestors: true,
          });
        }
        const dest = await this.uniquePath(
          PathUtils.join(destDir, PathUtils.filename(path)),
        );
        const sourceImages = PathUtils.join(PathUtils.parent(path), "images");
        if (type === "md" && (await this.countFiles(sourceImages)) > 0) {
          const imageRoot = PathUtils.join(destDir, "images");
          await IOUtils.makeDirectory(imageRoot, {
            ignoreExisting: true,
            createAncestors: true,
          });
          const stem = PathUtils.filename(dest).replace(/\.md$/i, "");
          const imageDest = await this.uniquePath(
            PathUtils.join(imageRoot, stem),
          );
          await IOUtils.makeDirectory(imageDest, { createAncestors: true });
          try {
            await this.copyDirectoryFiles(sourceImages, imageDest);
            const imageFolder = encodeURIComponent(
              PathUtils.filename(imageDest),
            );
            const markdown = await IOUtils.readUTF8(path);
            const rewritten = markdown
              .replace(
                /(!\[[^\]]*\]\(\s*<?)(?:\.\/)?images\//g,
                `$1images/${imageFolder}/`,
              )
              .replace(
                /(<img\b[^>]*\bsrc=["'])(?:\.\/)?images\//gi,
                `$1images/${imageFolder}/`,
              );
            await IOUtils.writeUTF8(dest, rewritten);
          } catch (e) {
            await IOUtils.remove(imageDest, {
              recursive: true,
              ignoreAbsent: true,
            });
            throw e;
          }
        } else {
          await IOUtils.copy(path, dest);
        }
        copied++;
      } catch (e) {
        errors.push(`${PathUtils.filename(path)}: ${this.errorMessage(e)}`);
      }
    }

    const lines = [`已导出 ${copied} 个文件`, dir];
    if (missing) lines.push(`${missing} 个附件不在本地磁盘`);
    if (errors.length) {
      lines.push(`${errors.length} 个导出失败,详情见调试日志`);
      this.log(`Export errors:\n  ${errors.join("\n  ")}`);
    }
    this.toast(lines, 5000);
    try {
      await Zotero.File.reveal(dir);
    } catch {}
  }

  async chooseExportFolderFromPrefs(win: Window): Promise<void> {
    const dir = await this.pickFolder(
      win as ZoteroWindow,
      String(getPref("exportDir") || ""),
    );
    if (!dir) return;
    setPref("exportDir", dir);
    const input = win.document.getElementById(
      `zotero-prefpane-${config.addonRef}-export-dir`,
    ) as HTMLInputElement | null;
    if (input) input.value = dir;
  }

  async testLocalApiFromPrefs(win: Window): Promise<void> {
    const btn = win.document.getElementById(
      `zotero-prefpane-${config.addonRef}-local-test`,
    ) as HTMLButtonElement | null;
    const status = win.document.getElementById(
      `zotero-prefpane-${config.addonRef}-local-test-status`,
    );
    const setStatus = (text: string, ok: boolean) => {
      if (!status) return;
      status.setAttribute("value", text);
      (status as HTMLElement).style.color = ok ? "#1d6e36" : "#b03232";
    };
    try {
      if (btn) btn.disabled = true;
      setStatus("测试中...", true);
      const input = win.document.getElementById(
        `zotero-prefpane-${config.addonRef}-local-api-url`,
      ) as HTMLInputElement | null;
      const rawUrl = String(
        input?.value || getPref("localApiUrl") || "",
      ).trim();
      const apiUrl = rawUrl.replace(/\/+$/, "");
      if (!apiUrl) throw new Error("请先填写 API 地址");
      const keyInput = win.document.getElementById(
        `zotero-prefpane-${config.addonRef}-local-api-key`,
      ) as HTMLInputElement | null;
      const key = String(
        keyInput?.value || getPref("localApiKey") || "",
      ).trim();
      const resp = await (win as Window).fetch(`${apiUrl}/v1/health`, {
        method: "GET",
        headers: key ? { Authorization: `Bearer ${key}` } : {},
      });
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
      let data: any = null;
      try {
        data = await resp.json();
      } catch {}
      if (!data || typeof data !== "object")
        throw new Error("健康检查返回无效响应");
      const tiers = await this.fetchServerTiers(apiUrl, key);
      if (tiers?.length) {
        this.serverTiers = tiers;
        this.serverTiersUrl = apiUrl;
        const cur = String(getPref("parseTier") || "standard").toLowerCase();
        setStatus(
          `V1 API 连接正常 · 支持档位: ${tiers.join(", ")}${
            tiers.includes(cur) ? "" : `（当前档位 ${cur} 不受支持）`
          }`,
          true,
        );
      } else {
        setStatus("V1 API 连接正常", true);
      }
    } catch (e) {
      setStatus(`测试失败: ${this.errorMessage(e)}`, false);
    } finally {
      if (btn) btn.disabled = false;
    }
  }

  private chooseExportFiles(
    win: ZoteroWindow,
    files: Array<{ att: Zotero.Item; path: string; type: string }>,
  ): Array<{ att: Zotero.Item; path: string; type: string }> | null {
    const byType = new Map<string, number>();
    for (const f of files) byType.set(f.type, (byType.get(f.type) || 0) + 1);
    if (byType.size <= 1) return files;

    const types = [...byType.entries()].sort((a, b) => b[1] - a[1]);
    const last = String(getPref("exportLastType") || "");
    const list: string[] = [];
    const mapping: string[] = [];
    if (last && byType.has(last)) {
      list.push(`${last} (${byType.get(last)})`);
      mapping.push(last);
    }
    list.push(`全部 (${files.length})`);
    mapping.push("");
    for (const [type, count] of types) {
      if (type === last) continue;
      list.push(`${type} (${count})`);
      mapping.push(type);
    }
    const sel = { value: 0 };
    if (!Services.prompt.select(win, "导出附件", "文件类型:", list, sel)) {
      return null;
    }
    const pick = mapping[sel.value];
    setPref("exportLastType", pick);
    return pick ? files.filter((f) => f.type === pick) : files;
  }

  private bindFolderPicker(win: Window): void {
    const button = win.document.getElementById(
      `zotero-prefpane-${config.addonRef}-export-choose`,
    );
    if (!button || button.hasAttribute("data-pdf2md-wired")) return;
    button.setAttribute("data-pdf2md-wired", "1");
    button.addEventListener("command", () =>
      this.chooseExportFolderFromPrefs(win).catch((e) =>
        this.log(`Choose folder failed: ${this.errorMessage(e)}`),
      ),
    );
  }

  private bindLocalApiTest(win: Window): void {
    const button = win.document.getElementById(
      `zotero-prefpane-${config.addonRef}-local-test`,
    );
    if (!button || button.hasAttribute("data-pdf2md-wired")) return;
    button.setAttribute("data-pdf2md-wired", "1");
    button.addEventListener("command", () =>
      this.testLocalApiFromPrefs(win).catch((e) =>
        this.log(`Local API test failed: ${this.errorMessage(e)}`),
      ),
    );
  }

  async reparseSelectedItems(win: ZoteroWindow): Promise<void> {
    const items = this.getSelectedItems(win);
    if (!items.length) {
      win.alert("未选择条目。");
      return;
    }
    const { jobs, skipped } = await this.collectReparseJobs(items);
    if (skipped.length) this.log(`Reparse skipped:\n  ${skipped.join("\n  ")}`);
    if (!jobs.length) {
      this.toast(
        ["PDF2MD: 没有可重新解析的结果", "仅支持已生成 Markdown/HTML 的条目"],
        5000,
      );
      return;
    }
    let tier: string | undefined;
    if (getPref("useLocalApi")) {
      const supported = await this.detectServerTiers();
      const options = supported?.length
        ? PARSE_TIERS.filter((t) => supported.includes(t))
        : [...PARSE_TIERS];
      const saved = String(getPref("parseTier") || "standard").toLowerCase();
      const labels = options.map((t) => (t === saved ? `${t}（当前默认）` : t));
      const sel = { value: Math.max(0, options.indexOf(saved)) };
      if (
        !Services.prompt.select(
          win,
          "重新解析",
          `将为 ${jobs.length} 个转换结果重新解析。请选择解析档位:`,
          labels,
          sel,
        )
      )
        return;
      tier = options[sel.value];
    }
    const preview = jobs
      .slice(0, 6)
      .map((j) => `• ${j.outputName}`)
      .join("\n");
    const more = jobs.length > 6 ? `\n…共 ${jobs.length} 个` : "";
    const ok = Services.prompt.confirm(
      win,
      "重新解析",
      `将删除以下已有结果并重新生成:\n\n${preview}${more}\n\n是否继续？`,
    );
    if (!ok) return;
    this.enqueueConvert(
      jobs.map((j) => j.att),
      win,
      {
        interactive: true,
        outputFormat: jobs[0].outputFormat,
        tier,
        replaceExisting: true,
        presetJobs: jobs,
      },
    );
  }

  private async collectReparseJobs(items: Zotero.Item[]): Promise<{
    jobs: ConversionJob[];
    skipped: string[];
  }> {
    const skipped: string[] = [];
    const jobs: ConversionJob[] = [];
    const seenOutputs = new Set<number>();
    const outputs: Zotero.Item[] = [];
    const pushOutput = (att: Zotero.Item | false | undefined) => {
      if (!att || !att.isAttachment?.()) return;
      if (!this.isConvertedOutput(att) || seenOutputs.has(att.id)) return;
      seenOutputs.add(att.id);
      outputs.push(att);
    };
    for (const item of items) {
      if (item.isAttachment()) {
        if (this.isConvertedOutput(item)) {
          pushOutput(item);
        } else if (this.isPDFAttachment(item)) {
          const parent = item.parentItem;
          if (!parent) {
            skipped.push(`${this.label(item)}: 无父条目，无法定位来源 PDF`);
            continue;
          }
          for (const id of parent.getAttachments())
            pushOutput(Zotero.Items.get(id));
        } else {
          skipped.push(`${this.label(item)}: 不是 PDF 或转换结果附件`);
        }
      } else if (item.isRegularItem()) {
        for (const id of item.getAttachments())
          pushOutput(Zotero.Items.get(id));
      } else {
        skipped.push(`${this.label(item)}: 不可重新解析`);
      }
    }

    for (const out of outputs) {
      const parent = out.parentItem || null;
      if (!parent) {
        skipped.push(`${this.label(out)}: 转换结果无父条目，无法定位来源 PDF`);
        continue;
      }
      const source = this.matchSourcePDF(parent, out);
      if (!source) {
        skipped.push(`${this.label(out)}: 找不到对应的来源 PDF`);
        continue;
      }
      try {
        const path = await source.getFilePathAsync();
        if (!path) {
          skipped.push(`${this.label(parent)}: PDF 不在本地磁盘`);
          continue;
        }
        const pdfName = PathUtils.filename(path);
        const outNameRaw = String(
          out.attachmentFilename || out.getField("title") || "",
        ).trim();
        const outputFormat: OutputFormat = /\.html?$/i.test(outNameRaw)
          ? "html"
          : "markdown";
        const outputName =
          outNameRaw ||
          this.outputName(
            parent,
            pdfName,
            this.countParentPDFAttachments(parent) > 1,
            outputFormat,
          );
        jobs.push({
          att: source,
          parent,
          path,
          pdfName,
          outputName,
          outputFormat,
          contentType: outputFormat === "html" ? "text/html" : "text/markdown",
          dataId: `L${source.libraryID}-${source.key || source.id}`,
          progressKey: `${source.libraryID}-${source.id}-${outputFormat}-reparse`,
          finished: false,
          saved: false,
          errMsg: "",
          tier: undefined,
          overwriteOf: out,
        });
      } catch (e) {
        skipped.push(`${this.label(out)}: ${this.errorMessage(e)}`);
      }
    }
    return { jobs, skipped };
  }

  private matchSourcePDF(
    parent: Zotero.Item,
    output: Zotero.Item,
  ): Zotero.Item | null {
    const pdfs = parent
      .getAttachments()
      .map((id) => Zotero.Items.get(id))
      .filter((att) => this.isPDFAttachment(att));
    if (!pdfs.length) return null;
    const outName = String(
      output.attachmentFilename || output.getField("title") || "",
    );
    const outStem = outName.replace(/\.(md|html?)$/i, "");
    if (outStem) {
      for (const pdf of pdfs) {
        const pdfStem = String(pdf.attachmentFilename || "").replace(
          /\.pdf$/i,
          "",
        );
        if (!pdfStem) continue;
        if (outStem === pdfStem || outStem.endsWith(` - ${pdfStem}`))
          return pdf;
      }
    }
    return pdfs.length === 1 ? pdfs[0] : null;
  }

  private isConvertedOutput(att?: Zotero.Item | false): boolean {
    if (!att || !att.isAttachment?.()) return false;
    try {
      if (!att.hasTag?.(ATTACHMENT_TAG)) return false;
    } catch {
      return false;
    }
    const name = String(att.attachmentFilename || att.getField("title") || "");
    if (/\.(md|html?)$/i.test(name)) return true;
    const ct = String(att.attachmentContentType || "");
    return ct === "text/markdown" || ct === "text/html";
  }

  private hasReparseCandidate(items: Zotero.Item[]): boolean {
    return items.some((item) => {
      if (item.isAttachment()) {
        if (this.isConvertedOutput(item)) return !!item.parentItem;
        if (!this.isPDFAttachment(item)) return false;
        const parent = item.parentItem;
        return (
          !!parent &&
          parent
            .getAttachments()
            .some((id) => this.isConvertedOutput(Zotero.Items.get(id)))
        );
      }
      if (item.isRegularItem()) {
        return item
          .getAttachments()
          .some((id) => this.isConvertedOutput(Zotero.Items.get(id)));
      }
      return false;
    });
  }

  private jobTier(job: ConversionJob): string {
    const tier = String(
      job.tier || getPref("parseTier") || "standard",
    ).toLowerCase();
    return PARSE_TIERS.includes(tier) ? tier : "standard";
  }

  private resolveTier(override?: string, supported?: string[] | null): string {
    const saved = String(getPref("parseTier") || "standard").toLowerCase();
    let tier = String(override || saved || "standard").toLowerCase();
    if (!PARSE_TIERS.includes(tier)) tier = "standard";
    const available = supported?.length ? supported : null;
    if (available && !available.includes(tier)) {
      const fallback =
        TIER_DEFAULT_ORDER.find((t) => available.includes(t)) || available[0];
      this.log(`Tier "${tier}" unsupported by server; using "${fallback}"`);
      this.toast(
        [`PDF2MD: 服务端不支持 ${tier} 档位，已改用 ${fallback}`],
        6000,
      );
      return fallback;
    }
    return tier;
  }

  private async detectServerTiers(): Promise<string[] | null> {
    let apiUrl: string;
    try {
      apiUrl = this.localApiUrl();
    } catch {
      return null;
    }
    const tiers = await this.fetchServerTiers(
      apiUrl,
      String(getPref("localApiKey") || "").trim(),
    );
    if (tiers?.length) {
      this.serverTiers = tiers;
      this.serverTiersUrl = apiUrl;
    }
    return tiers;
  }

  private async fetchServerTiers(
    apiUrl: string,
    apiKey: string,
  ): Promise<string[] | null> {
    try {
      const headers: Record<string, string> = apiKey
        ? { Authorization: `Bearer ${apiKey}` }
        : {};
      const resp = await this.fetchWithTimeout(
        `${apiUrl}/v1/tiers`,
        { method: "GET", headers },
        8000,
      );
      if (!resp.ok) return null;
      const data: any = await resp.json();
      return this.parseTiersResponse(data);
    } catch (e) {
      this.log(`Tier detection failed: ${this.errorMessage(e)}`);
      return null;
    }
  }

  private parseTiersResponse(data: any): string[] | null {
    const rows: any[] = Array.isArray(data?.data)
      ? data.data
      : Array.isArray(data?.tiers)
        ? data.tiers
        : [];
    const out: string[] = [];
    for (const row of rows) {
      if (row && typeof row === "object" && row.available === false) continue;
      const id = String(
        typeof row === "string" ? row : row?.id || row?.tier || row?.name || "",
      )
        .toLowerCase()
        .trim();
      if (PARSE_TIERS.includes(id) && !out.includes(id)) out.push(id);
    }
    return out.length ? out : null;
  }

  private refreshTierStatus(win: Window): void {
    const labelId = `zotero-prefpane-${config.addonRef}-tier-status`;
    const label = win.document.getElementById(labelId);
    if (!label || !getPref("useLocalApi")) return;
    label.setAttribute("value", "检测服务端档位中…");
    this.detectServerTiers().then((tiers) => {
      const el = win.document.getElementById(labelId);
      if (!el) return;
      const cur = String(getPref("parseTier") || "standard").toLowerCase();
      el.setAttribute(
        "value",
        tiers?.length
          ? `服务端支持: ${tiers.join(", ")}${
              tiers.includes(cur) ? "" : ` · 当前 ${cur} 不受支持`
            }`
          : "未能检测服务端档位",
      );
    });
  }

  private async removePreviousOutput(job: ConversionJob): Promise<void> {
    const old = job.overwriteOf;
    job.overwriteOf = null;
    if (!old) return;
    let oldPath = "";
    try {
      oldPath = String(old.getFilePath?.() || "");
    } catch {}
    try {
      await old.eraseTx();
      this.log(
        `Re-parse: removed previous output ${
          old.attachmentFilename || old.getField("title") || old.id
        }`,
      );
    } catch (e) {
      this.log(
        `Re-parse: remove previous output failed: ${this.errorMessage(e)}`,
      );
    }
    if (oldPath && job.outputFormat === "markdown") {
      // Only Markdown outputs own the sibling images/ folder; an HTML
      // re-parse must not delete images belonging to a Markdown sibling.
      try {
        const oldImages = PathUtils.join(PathUtils.parent(oldPath), "images");
        if (await IOUtils.exists(oldImages)) {
          await IOUtils.remove(oldImages, {
            recursive: true,
            ignoreAbsent: true,
          });
        }
      } catch {}
    }
  }

  private hasProcessableSelection(items: Zotero.Item[]): boolean {
    return items.some((item) => {
      if (item.isAttachment()) return true;
      if (!item.isRegularItem()) return false;
      return item.getAttachments().some((id) => {
        const att = Zotero.Items.get(id);
        return !!att?.isAttachment?.();
      });
    });
  }

  private estimateJobs(items: Zotero.Item[]): number {
    const seen = new Set<number>();
    for (const item of items) {
      if (this.isPDFAttachment(item)) {
        seen.add(item.id);
      } else if (item.isRegularItem()) {
        for (const id of item.getAttachments()) {
          const att = Zotero.Items.get(id);
          if (this.isPDFAttachment(att)) seen.add(att.id);
        }
      }
    }
    return Math.max(1, seen.size);
  }

  private enqueueSignature(items: Zotero.Item[], opts: ConvertOptions): string {
    const ids = items
      .map((item) => item.id)
      .sort((a, b) => a - b)
      .join(",");
    const mode = opts.replaceExisting
      ? `reparse:${opts.tier || ""}`
      : opts.outputFormat;
    return `${mode}:${ids}`;
  }

  private getSelectedItems(win: ZoteroWindow): Zotero.Item[] {
    return win.ZoteroPane.getSelectedItems();
  }

  private isPDFAttachment(item?: Zotero.Item | false): item is Zotero.Item {
    if (!item || !item.isAttachment()) return false;
    try {
      if (item.isPDFAttachment()) return true;
    } catch {}
    return item.attachmentContentType === "application/pdf";
  }

  private countParentPDFAttachments(parent: Zotero.Item): number {
    return parent
      .getAttachments()
      .filter((id) => this.isPDFAttachment(Zotero.Items.get(id))).length;
  }

  private hasOutputAttachment(
    parent: Zotero.Item,
    outputName: string,
  ): boolean {
    for (const id of parent.getAttachments()) {
      const att = Zotero.Items.get(id);
      if (!att?.isAttachment()) continue;
      if (
        att.attachmentFilename === outputName ||
        att.getField("title") === outputName
      ) {
        return true;
      }
    }
    return false;
  }

  private outputName(
    parent: Zotero.Item | null,
    pdfName: string,
    includePDFName: boolean,
    outputFormat: OutputFormat,
  ): string {
    let base = "";
    if (parent) {
      base = parent.getDisplayTitle() || String(parent.getField("title") || "");
    }
    if (!base) base = String(pdfName || "").replace(/\.pdf$/i, "");
    if (parent && includePDFName) {
      base += ` - ${String(pdfName || "").replace(/\.pdf$/i, "")}`;
    }
    return `${this.sanitize(base)}.${outputFormat === "html" ? "html" : "md"}`;
  }

  private label(item: Zotero.Item): string {
    try {
      return item.getDisplayTitle();
    } catch {
      return `item ${item.id}`;
    }
  }

  private stateText(r: any): string {
    const state = String(r?.state || r?.status || "");
    if (state === "waiting-file") return "等待文件";
    if (state === "pending") return "排队中";
    if (
      state === "running" ||
      state === "converting" ||
      state === "processing"
    ) {
      return "解析中";
    }
    return state || "处理中";
  }

  private setLine(
    job: ConversionJob,
    status: string,
    kind?: "done" | "error",
  ): void {
    if (kind !== "done") this.statusCurrent(job, status);
    this.statusLine(
      job.progressKey,
      `• ${this.short(job.pdfName)}: ${status}`,
      kind,
    );
  }

  private statusShow(headline: string): void {
    this.progressState = {
      headline,
      note: "",
      rows: new Map(),
      total: 0,
      done: 0,
      queued: 0,
      current: "",
      currentStatus: "",
      active: true,
      minimized: false,
    };
    this.statusCancelTimer();
    this.renderProgressUI();
  }

  private statusHeadline(text: string): void {
    this.progressState.headline = text;
    this.renderProgressUI();
  }

  private statusLine(key: string, text: string, kind?: "done" | "error"): void {
    this.progressState.rows.set(key, { text, kind });
    this.renderProgressUI();
  }

  private statusTotal(total: number): void {
    this.progressState.total = total;
    this.renderProgressUI();
  }

  private statusDone(done: number): void {
    this.progressState.done = done;
    this.renderProgressUI();
  }

  private statusQueued(queued: number): void {
    this.progressState.queued = Math.max(0, queued);
    this.renderProgressUI();
  }

  private statusCurrent(job: ConversionJob, status: string): void {
    this.progressState.current = this.short(job.pdfName, 42);
    this.progressState.currentStatus = status;
    this.renderProgressUI();
  }

  private statusNote(text: string): void {
    this.progressState.note = text;
    this.renderProgressUI();
  }

  private statusClose(delay: number): void {
    this.progressState.active = false;
    this.renderProgressUI();
    this.statusCancelTimer();
    const s = this.status;
    if (!s) return;
    s.timer = s.win.setTimeout(() => {
      s.el.remove();
      if (this.status === s) this.status = null;
      this.clearProgressState();
      this.queueTotal = 0;
      this.queueDone = 0;
    }, delay);
  }

  private statusCancelTimer(): void {
    const s = this.status;
    if (s?.timer) {
      s.win.clearTimeout(s.timer);
      s.timer = null;
    }
  }

  private showCurrentProgress(): void {
    if (!this.hasDisplayableProgress()) return;
    this.progressState.minimized = false;
    this.renderProgressUI();
  }

  private minimizeProgress(): void {
    if (!this.hasDisplayableProgress()) return;
    this.progressState.minimized = true;
    this.renderProgressUI();
  }

  private hasDisplayableProgress(): boolean {
    return (
      !!this.progressState.headline ||
      !!this.progressState.note ||
      this.progressState.rows.size > 0
    );
  }

  private clearProgressState(): void {
    this.progressState = {
      headline: "",
      note: "",
      rows: new Map(),
      total: 0,
      done: 0,
      queued: 0,
      current: "",
      currentStatus: "",
      active: false,
      minimized: false,
    };
  }

  private renderProgressUI(): void {
    if (!this.hasDisplayableProgress()) return;
    const win = Zotero.getMainWindow() as ZoteroWindow | null;
    if (!win) return;
    const doc = win.document;
    if (
      !this.status ||
      !this.status.el.isConnected ||
      this.status.win !== win
    ) {
      this.status?.el.remove();
      const el = doc.createElementNS(HTML_NS, "div");
      el.id = `${config.addonRef}-status`;
      doc.documentElement.appendChild(el);
      this.status = { win, el, timer: null };
    }

    const s = this.status;
    s.el.replaceChildren();
    s.el.hidden = false;
    if (this.progressState.minimized) {
      this.renderProgressPill(s);
    } else {
      this.renderProgressPanel(s);
    }
  }

  private renderProgressPill(s: StatusBox): void {
    s.el.style.cssText =
      "position:fixed;right:14px;bottom:14px;z-index:99999;background:canvas;" +
      "color:canvastext;border:1px solid color-mix(in srgb, canvastext 25%, transparent);" +
      "border-radius:999px;box-shadow:0 2px 10px rgba(0,0,0,.3);padding:7px 11px;" +
      "font:menu;max-width:300px;cursor:pointer;user-select:none;";
    const label = s.win.document.createElementNS(HTML_NS, "div");
    label.style.cssText =
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.4;font-weight:600;";
    label.textContent = this.progressTitle();
    s.el.appendChild(label);
    s.el.onclick = () => this.showCurrentProgress();
  }

  private renderProgressPanel(s: StatusBox): void {
    s.el.onclick = null;
    s.el.style.cssText =
      "position:fixed;right:14px;bottom:14px;z-index:99999;background:canvas;" +
      "color:canvastext;border:1px solid color-mix(in srgb, canvastext 25%, transparent);" +
      "border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.3);padding:9px 12px;" +
      "font:menu;max-width:360px;cursor:default;user-select:none;";
    const doc = s.win.document;
    const headWrap = doc.createElementNS(HTML_NS, "div");
    headWrap.style.cssText = "display:flex;align-items:center;gap:10px;";
    const head = doc.createElementNS(HTML_NS, "div");
    head.style.cssText =
      "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.5;font-weight:600;flex:1;";
    head.textContent = this.progressTitle();
    const close = doc.createElementNS(HTML_NS, "div");
    close.textContent = "x";
    close.style.cssText = "cursor:pointer;opacity:.55;";
    close.addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.minimizeProgress();
    });
    headWrap.append(head, close);
    s.el.appendChild(headWrap);

    const list = doc.createElementNS(HTML_NS, "div");
    list.style.cssText =
      "display:block;max-height:40vh;overflow-y:auto;white-space:pre-line;line-height:1.5;";
    list.textContent = this.progressSummaryText();
    s.el.appendChild(list);

    if (this.progressState.note) {
      const note = doc.createElementNS(HTML_NS, "div");
      note.style.cssText =
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.5;opacity:.65;";
      note.textContent = this.progressState.note;
      s.el.appendChild(note);
    }
  }

  private progressSummaryText(): string {
    const total = this.progressState.total || this.progressState.rows.size;
    const done = this.progressState.done;
    const remaining = Math.max(0, total - done);
    const lines = [];
    if (this.progressState.current) {
      lines.push(
        `当前任务: ${this.progressState.current}` +
          (this.progressState.currentStatus
            ? ` (${this.progressState.currentStatus})`
            : ""),
      );
    }
    if (total) {
      lines.push(`剩余任务: ${remaining} / ${total}`);
    }
    if (!lines.length) {
      lines.push(
        [...this.progressState.rows.values()]
          .map((row) => row.text)
          .join("\n") || "暂无任务进度",
      );
    }
    return lines.join("\n");
  }

  private progressTitle(): string {
    if (!this.progressState.active || !this.progressState.total) {
      return this.progressState.headline || "PDF2MD";
    }
    const total = this.progressState.total;
    const prefix =
      this.progressState.headline.replace(/\s+\d+\/\d+$/, "") || "PDF2MD";
    return `${prefix} ${this.progressState.done}/${total}`;
  }

  private toast(lines: string[], duration = 4000): void {
    const win = Zotero.getMainWindow() as ZoteroWindow | null;
    if (!win) return;
    const doc = win.document;
    const el = doc.createElementNS(HTML_NS, "div");
    el.className = `${config.addonRef}-toast`;
    el.style.cssText =
      "position:fixed;right:14px;bottom:14px;z-index:99999;background:canvas;" +
      "color:canvastext;border:1px solid color-mix(in srgb, canvastext 25%, transparent);" +
      "border-radius:8px;box-shadow:0 2px 10px rgba(0,0,0,.3);padding:9px 12px;" +
      "font:menu;max-width:360px;cursor:pointer;user-select:none;";
    const st = this.status;
    if (st?.el.isConnected && !st.el.hidden) {
      el.style.bottom = `${14 + st.el.getBoundingClientRect().height + 10}px`;
    }
    for (const [i, text] of lines.entries()) {
      const d = doc.createElementNS(HTML_NS, "div");
      d.style.cssText =
        "white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.5;" +
        (i === 0 ? "font-weight:600;" : "");
      d.textContent = text;
      el.appendChild(d);
    }
    el.addEventListener("click", () => el.remove());
    doc.documentElement.appendChild(el);
    win.setTimeout(() => el.remove(), duration);
  }

  private async pickFolder(
    win: ZoteroWindow,
    startDir: string,
  ): Promise<string> {
    const nsIFilePicker = Components.interfaces.nsIFilePicker;
    const fp =
      Components.classes["@mozilla.org/filepicker;1"].createInstance(
        nsIFilePicker,
      );
    if (Zotero.platformMajorVersion >= 120) {
      fp.init(win.browsingContext, "选择文件夹", nsIFilePicker.modeGetFolder);
    } else {
      fp.init(win, "选择文件夹", nsIFilePicker.modeGetFolder);
    }
    if (startDir) {
      try {
        fp.displayDirectory = Zotero.File.pathToFile(startDir);
      } catch {}
    }
    const rv = await new Promise<number>((resolve) => fp.open(resolve));
    if (rv !== nsIFilePicker.returnOK) return "";
    return fp.file.path;
  }

  private async uniquePath(dest: string): Promise<string> {
    if (!(await IOUtils.exists(dest))) return dest;
    const dir = PathUtils.parent(dest);
    const name = PathUtils.filename(dest);
    const dot = name.lastIndexOf(".");
    const base = dot > 0 ? name.slice(0, dot) : name;
    const ext = dot > 0 ? name.slice(dot) : "";
    for (let i = 2; i < 1000; i++) {
      const cand = PathUtils.join(dir, `${base} (${i})${ext}`);
      if (!(await IOUtils.exists(cand))) return cand;
    }
    throw new Error(`no unique name for ${dest}`);
  }

  private sanitize(name: string): string {
    let out: string;
    try {
      out = Zotero.File.getValidFileName(name);
    } catch {
      out = String(name).replace(/[\\/:*?"<>|]/g, "_");
    }
    out = out.trim().slice(0, 100).trim();
    return out || "Untitled";
  }

  private async api(
    method: string,
    url: string,
    body: unknown,
    token: string,
  ): Promise<any> {
    const opts: RequestInit = {
      method,
      headers: { Accept: "*/*" },
    };
    if (token)
      (opts.headers as Record<string, string>).Authorization =
        `Bearer ${token}`;
    if (body) {
      (opts.headers as Record<string, string>)["Content-Type"] =
        "application/json";
      opts.body = JSON.stringify(body);
    }
    const resp = await this.fetch(url, opts);
    let json: any = null;
    try {
      json = await resp.json();
    } catch {}
    if (!resp.ok) {
      throw new Error(
        `MinerU HTTP ${resp.status}${json?.msg ? `: ${json.msg}` : ""}`,
      );
    }
    if (!json || json.code !== 0) {
      throw new Error(
        `MinerU error ${json ? `${json.code}: ${json.msg}` : "(bad response)"}`,
      );
    }
    return json.data;
  }

  private fetch(url: string, opts?: RequestInit): Promise<Response> {
    return this.mainWindow().fetch(url, opts);
  }

  private async fetchWithTimeout(
    url: string,
    opts: RequestInit,
    timeout: number,
  ): Promise<Response> {
    const win = this.mainWindow();
    if (!timeout || !win.AbortController) return win.fetch(url, opts);
    const controller = new win.AbortController();
    const timer = win.setTimeout(() => controller.abort(), timeout);
    try {
      return await win.fetch(url, { ...opts, signal: controller.signal });
    } finally {
      win.clearTimeout(timer);
    }
  }

  private localApiUrl(): string {
    const apiUrl = String(getPref("localApiUrl") || "").replace(/\/+$/, "");
    if (!apiUrl) throw new Error("local API URL not configured");
    return apiUrl;
  }

  private localApiHeaders(): Record<string, string> {
    const key = String(getPref("localApiKey") || "").trim();
    return key ? { Authorization: `Bearer ${key}` } : {};
  }

  private async localV1JSON(url: string, opts: RequestInit): Promise<any> {
    const resp = await this.fetchWithTimeout(url, opts, 60000);
    let data: any;
    try {
      data = await resp.json();
    } catch {
      throw new Error(`V1 API HTTP ${resp.status}: invalid JSON`);
    }
    if (!resp.ok) {
      const detail = data?.detail?.message || data?.detail || data?.message;
      throw new Error(
        `V1 API HTTP ${resp.status}${detail ? `: ${String(detail)}` : ""}`,
      );
    }
    return data;
  }

  private sha256Hex(bytes: Uint8Array): string {
    const hash = Components.classes[
      "@mozilla.org/security/hash;1"
    ].createInstance(Components.interfaces.nsICryptoHash);
    hash.init(hash.SHA256);
    hash.update(bytes, bytes.length);
    return Array.from(hash.finish(false) as string, (char) =>
      char.charCodeAt(0).toString(16).padStart(2, "0"),
    ).join("");
  }

  private responseLooksLikeJSON(resp: Response): boolean {
    return String(resp.headers.get("content-type") || "")
      .toLowerCase()
      .includes("json");
  }

  private jobTmpDir(job: ConversionJob): string {
    return PathUtils.join(
      Zotero.getTempDirectory().path,
      `${config.addonRef}-${job.dataId}-${Date.now()}`,
    );
  }

  private zipImageRelativePath(entry: string): string {
    const normalized = entry.replace(/\\/g, "/");
    const marker = "/images/";
    const rel = normalized.startsWith("images/")
      ? normalized.slice("images/".length)
      : normalized.includes(marker)
        ? normalized.slice(normalized.indexOf(marker) + marker.length)
        : "";
    if (
      !rel ||
      rel.split("/").some((part) => !part || part === "." || part === "..")
    ) {
      return "";
    }
    return rel;
  }

  private isZipImageEntry(entry: string): boolean {
    const normalized = entry.replace(/\\/g, "/").toLowerCase();
    if (
      !(normalized.startsWith("images/") || normalized.includes("/images/"))
    ) {
      return false;
    }
    return /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(normalized);
  }

  private async copyCompanionImages(
    att: Zotero.Item,
    imagesDir: string,
  ): Promise<number> {
    const mdPath = att.getFilePath();
    if (!mdPath || !(await IOUtils.exists(imagesDir))) return 0;
    const destDir = PathUtils.join(PathUtils.parent(mdPath), "images");
    await IOUtils.remove(destDir, { recursive: true, ignoreAbsent: true });
    await IOUtils.makeDirectory(destDir, {
      createAncestors: true,
      ignoreExisting: true,
    });
    await this.copyDirectoryFiles(imagesDir, destDir);
    return this.countFiles(destDir);
  }

  private async copyDirectoryFiles(
    sourceDir: string,
    destDir: string,
  ): Promise<void> {
    for (const child of await IOUtils.getChildren(sourceDir)) {
      const dest = PathUtils.join(destDir, PathUtils.filename(child));
      const info = await IOUtils.stat(child);
      if (info.type === "directory") {
        await IOUtils.makeDirectory(dest, {
          createAncestors: true,
          ignoreExisting: true,
        });
        await this.copyDirectoryFiles(child, dest);
      } else {
        await IOUtils.copy(child, dest);
      }
    }
  }

  private async countFiles(dir: string): Promise<number> {
    if (!(await IOUtils.exists(dir))) return 0;
    let count = 0;
    for (const child of await IOUtils.getChildren(dir)) {
      const info = await IOUtils.stat(child);
      count += info.type === "directory" ? await this.countFiles(child) : 1;
    }
    return count;
  }

  private async removeTemp(tmpDir: string): Promise<void> {
    try {
      await IOUtils.remove(tmpDir, { recursive: true, ignoreAbsent: true });
    } catch (e) {
      this.log(`Temp cleanup deferred: ${this.errorMessage(e)}`);
    }
  }

  private getIntPref(
    key: keyof _ZoteroTypes.Prefs["PluginPrefsMap"],
    fallback: number,
    min: number,
    max: number,
  ): number {
    let value = parseInt(String(getPref(key)), 10);
    if (!Number.isFinite(value)) value = fallback;
    return Math.min(max, Math.max(min, value));
  }

  private mainWindow(): ZoteroWindow {
    const win = Zotero.getMainWindow() as ZoteroWindow | null;
    if (!win) throw new Error("no Zotero window available");
    return win;
  }

  private short(name: string, max = 32): string {
    const text = String(name || "");
    if (text.length <= max) return text;
    return `${text.slice(0, Math.max(0, max - 1))}…`;
  }

  private errorMessage(e: any): string {
    return String(e?.message || e || "Unknown error");
  }

  private log(msg: string): void {
    ztoolkit.log(`PDF2MD: ${msg}`);
  }
}
