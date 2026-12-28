import * as pdfjsLib from 'pdfjs-dist';
import pdfWorkerUrl from 'pdfjs-dist/build/pdf.worker.min.mjs?url';
import type { StatementFileError, StatementFileResult } from './statementFile';
import { parseSuicaPdfItems, toStatementFileResult, type PdfTextItem } from './suicaPdfParser';

/*
 * ブラウザ内だけでモバイルSuicaの「残高ご利用明細」PDFを読み取る。
 * 外部通信やサーバー送信は一切行わず、PDF選択時のみ動的インポートされる。
 */

const MAX_PDF_BYTES = 20 * 1024 * 1024;
let workerConfigured = false;

function ensureWorkerConfigured() {
  if (workerConfigured) return;
  if (typeof window !== 'undefined' && pdfWorkerUrl) {
    pdfjsLib.GlobalWorkerOptions.workerSrc = pdfWorkerUrl;
  }
  workerConfigured = true;
}

/** 先頭バイトが %PDF- で始まるか判定する */
export function isPdfBytes(bytes: ArrayBuffer | Uint8Array): boolean {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data.length < 5) return false;
  return data[0] === 0x25 && data[1] === 0x50 && data[2] === 0x44 && data[3] === 0x46 && data[4] === 0x2d;
}

/**
 * PDF バイト列から座標付きテキストを抽出し、モバイルSuica残高ご利用明細として解析する。
 */
export async function readSuicaPdf(
  bytes: ArrayBuffer | Uint8Array,
  todayDate: string,
): Promise<StatementFileResult | StatementFileError> {
  const data = bytes instanceof Uint8Array ? new Uint8Array(bytes) : new Uint8Array(bytes.slice(0));
  if (data.byteLength === 0) {
    return { error: 'PDFファイルが空です' };
  }
  if (data.byteLength > MAX_PDF_BYTES) {
    return { error: 'PDFファイルが大きすぎます（20MB以下にしてください）' };
  }
  if (!isPdfBytes(data)) {
    return { error: 'PDFファイルとして認識できませんでした' };
  }

  ensureWorkerConfigured();

  let task: pdfjsLib.PDFDocumentLoadingTask | undefined;
  try {
    task = pdfjsLib.getDocument({
      data,
      disableFontFace: true,
      useSystemFonts: false,
    });
    const doc = await task.promise;

    const items: PdfTextItem[] = [];
    for (let pageNo = 1; pageNo <= doc.numPages; pageNo++) {
      const page = await doc.getPage(pageNo);
      const tc = await page.getTextContent();
      for (const raw of tc.items) {
        if (!('str' in raw) || typeof raw.str !== 'string') continue;
        if (!raw.str.trim()) continue;
        const transform = Array.isArray(raw.transform) ? raw.transform : [1, 0, 0, 1, 0, 0];
        items.push({
          page: pageNo,
          x: Number(transform[4]) || 0,
          y: Number(transform[5]) || 0,
          width: typeof raw.width === 'number' ? raw.width : 0,
          text: raw.str,
        });
      }
      page.cleanup();
    }

    const parsed = parseSuicaPdfItems(items, todayDate);
    if ('error' in parsed) return parsed;
    return toStatementFileResult(parsed);
  } catch (err) {
    const name = err instanceof Error ? err.name : '';
    if (name === 'PasswordException') {
      return { error: 'パスワード付きのPDFは読み込めません' };
    }
    return { error: 'PDFを読み込めませんでした（破損しているか未対応の形式です）' };
  } finally {
    if (task) {
      try {
        await task.destroy();
      } catch {
        // 終了時の破棄失敗は無視する
      }
    }
  }
}
