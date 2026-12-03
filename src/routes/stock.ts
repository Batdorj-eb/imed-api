import { Router, Request, Response } from "express";
import { z } from "zod";
import { query } from "../db/connection.js";
import { authenticate, authorize } from "../middleware/auth.js";
import { config } from "../config/index.js";

const ORG_TYPES = ["PHARMACY", "SUPPLIER", "FACTORY"] as const;
type OrgType = (typeof ORG_TYPES)[number];
const CHUNK_SIZE = 50_000;

const dateField = z
  .string()
  .trim()
  .refine((value) => value === "" || /^\d{4}-\d{2}-\d{2}$/.test(value), "Огноо YYYY-MM-DD байна");

const rowSchema = z.object({
  product_id: z.coerce.number().int().positive(),
  batch_no: z.string().trim().min(1, "Цувралын дугаар заавал").max(100),
  barcode: z.string().trim().min(1, "Зураасан код заавал").max(64),
  registration_no: z.string().trim().min(1, "Бүртгэлийн дугаар заавал").max(64),
  quantity: z.coerce.number().nonnegative("Үлдэгдэл 0-ээс бага байж болохгүй"),
  unit_price: z.coerce.number().nonnegative("Үнэ 0-ээс бага байж болохгүй"),
  origin: z.enum(["DOMESTIC", "IMPORTED"]),
  expiry_date: dateField.optional().default(""),
  manufacture_date: dateField.optional().default(""),
  branch_no: z.string().trim().max(32).optional().default(""),
});

type StockInput = z.infer<typeof rowSchema>;

interface StockRowRecord {
  id: number;
  product_id: number;
  product_name: string;
  brand: string;
  batch_no: string;
  barcode: string;
  registration_no: string;
  quantity: string;
  unit_price: string;
  origin: "DOMESTIC" | "IMPORTED";
  expiry_date: string | null;
  manufacture_date: string | null;
  branch_no: string;
}

interface SubmissionRecord {
  id: number;
  balance_date: string;
  idempotency_key: string;
  remote_batch_id: number | null;
  status: string;
  row_total: number;
  message: string;
  created_at: string;
}

export const stockRoutes = Router();

function orgType(): OrgType {
  const value = config.pmd.orgType.toUpperCase();
  if (ORG_TYPES.includes(value as OrgType)) return value as OrgType;
  return "SUPPLIER";
}

function needsBranch(type: OrgType) {
  return type === "PHARMACY" || type === "FACTORY";
}

function needsDates(origin: StockInput["origin"], type: OrgType) {
  return origin === "DOMESTIC" || type === "FACTORY";
}

function emptyToNull(value: string) {
  return value ? value : null;
}

function validationError(error: z.ZodError) {
  return error.issues[0]?.message || "Мэдээлэл дутуу байна";
}

function extraFieldError(input: StockInput, type: OrgType): string | null {
  if (needsDates(input.origin, type) && (!input.expiry_date || !input.manufacture_date)) {
    return "Дотоод үлдэгдэлд дуусах хугацаа, үйлдвэрлэсэн огноо заавал";
  }
  if (needsBranch(type) && !input.branch_no) {
    return "Энэ байгууллагын төрөлд салбарын дугаар заавал";
  }
  return null;
}

function pmdConfigError(): string | null {
  if (!config.pmd.apiKey) return "PMD_API_KEY тохируулаагүй байна";
  if (!/^\d{7}$/.test(config.pmd.orgRegNo)) return "PMD_ORG_REG_NO 7 оронтой тоо байна";
  if (!ORG_TYPES.includes(config.pmd.orgType.toUpperCase() as OrgType)) {
    return "PMD_ORG_TYPE нь PHARMACY, SUPPLIER, FACTORY байна";
  }
  if (!config.pmd.stockUrl.startsWith("https://")) return "PMD хаяг HTTPS байна";
  return null;
}

function balanceDate() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Ulaanbaatar",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

function mapRow(row: StockRowRecord) {
  return {
    ...row,
    quantity: Number(row.quantity),
    unit_price: Number(row.unit_price),
    expiry_date: row.expiry_date,
    manufacture_date: row.manufacture_date,
  };
}

const rowSelect = `
  SELECT s.id, s.product_id, p.name AS product_name, p.brand,
         s.batch_no, s.barcode, s.registration_no, s.quantity, s.unit_price, s.origin,
         to_char(s.expiry_date, 'YYYY-MM-DD') AS expiry_date,
         to_char(s.manufacture_date, 'YYYY-MM-DD') AS manufacture_date,
         s.branch_no
  FROM stock_rows s
  JOIN products p ON p.id = s.product_id
`;

async function readBody(res: globalThis.Response) {
  const text = await res.text();
  if (!text) return {};
  try {
    return JSON.parse(text) as {
      success?: boolean;
      message?: string;
      data?: {
        batch_id?: number;
        id?: number;
        status?: string;
        row_total?: number;
        reused?: boolean;
        errors?: unknown;
      };
    };
  } catch {
    return { success: false, message: text.slice(0, 300) };
  }
}

stockRoutes.get("/", authenticate, async (_req: Request, res: Response) => {
  const rows = await query<StockRowRecord[]>(`${rowSelect} ORDER BY p.name, s.batch_no`);
  const submissions = await query<SubmissionRecord[]>(
    `SELECT id, to_char(balance_date, 'YYYY-MM-DD') AS balance_date, idempotency_key,
            remote_batch_id, status, row_total, message, created_at
     FROM stock_submissions
     ORDER BY created_at DESC
     LIMIT 8`
  );

  res.json({
    rows: rows.map(mapRow),
    submissions,
    orgType: orgType(),
    pmdReady: pmdConfigError() === null,
  });
});

stockRoutes.post("/", authenticate, authorize("editor"), async (req: Request, res: Response) => {
  const parsed = rowSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: validationError(parsed.error) });
    return;
  }

  const type = orgType();
  const extra = extraFieldError(parsed.data, type);
  if (extra) {
    res.status(400).json({ error: extra });
    return;
  }

  const products = await query<{ id: number }[]>("SELECT id FROM products WHERE id = $1", [parsed.data.product_id]);
  if (!products[0]) {
    res.status(400).json({ error: "Бараа олдсонгүй" });
    return;
  }

  try {
    const inserted = await query<{ id: number }[]>(
      `INSERT INTO stock_rows
        (product_id, batch_no, barcode, registration_no, quantity, unit_price, origin, expiry_date, manufacture_date, branch_no)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING id`,
      [
        parsed.data.product_id,
        parsed.data.batch_no,
        parsed.data.barcode,
        parsed.data.registration_no,
        parsed.data.quantity,
        parsed.data.unit_price,
        parsed.data.origin,
        emptyToNull(parsed.data.expiry_date),
        emptyToNull(parsed.data.manufacture_date),
        parsed.data.branch_no,
      ]
    );
    res.status(201).json({ id: inserted[0].id });
  } catch (err: unknown) {
    if (typeof err === "object" && err && "code" in err && err.code === "23505") {
      res.status(409).json({ error: "Энэ бараа, зураасан код, цувралын дугаар аль хэдийн бүртгэлтэй" });
      return;
    }
    throw err;
  }
});

stockRoutes.put("/:id", authenticate, authorize("editor"), async (req: Request, res: Response) => {
  const parsed = rowSchema.safeParse(req.body);
  if (!parsed.success) {
    res.status(400).json({ error: validationError(parsed.error) });
    return;
  }

  const type = orgType();
  const extra = extraFieldError(parsed.data, type);
  if (extra) {
    res.status(400).json({ error: extra });
    return;
  }

  const products = await query<{ id: number }[]>("SELECT id FROM products WHERE id = $1", [parsed.data.product_id]);
  if (!products[0]) {
    res.status(400).json({ error: "Бараа олдсонгүй" });
    return;
  }

  try {
    const updated = await query<{ id: number }[]>(
      `UPDATE stock_rows
       SET product_id = $1, batch_no = $2, barcode = $3, registration_no = $4, quantity = $5,
           unit_price = $6, origin = $7, expiry_date = $8, manufacture_date = $9, branch_no = $10
       WHERE id = $11
       RETURNING id`,
      [
        parsed.data.product_id,
        parsed.data.batch_no,
        parsed.data.barcode,
        parsed.data.registration_no,
        parsed.data.quantity,
        parsed.data.unit_price,
        parsed.data.origin,
        emptyToNull(parsed.data.expiry_date),
        emptyToNull(parsed.data.manufacture_date),
        parsed.data.branch_no,
        req.params.id,
      ]
    );
    if (!updated[0]) {
      res.status(404).json({ error: "Үлдэгдэл олдсонгүй" });
      return;
    }
    res.json({ id: updated[0].id });
  } catch (err: unknown) {
    if (typeof err === "object" && err && "code" in err && err.code === "23505") {
      res.status(409).json({ error: "Энэ бараа, зураасан код, цувралын дугаар аль хэдийн бүртгэлтэй" });
      return;
    }
    throw err;
  }
});

stockRoutes.delete("/:id", authenticate, authorize("editor"), async (req: Request, res: Response) => {
  const deleted = await query<{ id: number }[]>("DELETE FROM stock_rows WHERE id = $1 RETURNING id", [req.params.id]);
  if (!deleted[0]) {
    res.status(404).json({ error: "Үлдэгдэл олдсонгүй" });
    return;
  }
  res.json({ ok: true });
});

stockRoutes.post("/send", authenticate, authorize("editor"), async (_req: Request, res: Response) => {
  const configError = pmdConfigError();
  if (configError) {
    res.status(400).json({ error: configError });
    return;
  }

  const type = orgType();
  const rows = await query<StockRowRecord[]>(`${rowSelect} ORDER BY s.id`);
  if (rows.length === 0) {
    res.status(400).json({ error: "Илгээх үлдэгдэл алга" });
    return;
  }

  for (const row of rows) {
    const input: StockInput = {
      product_id: row.product_id,
      batch_no: row.batch_no,
      barcode: row.barcode,
      registration_no: row.registration_no,
      quantity: Number(row.quantity),
      unit_price: Number(row.unit_price),
      origin: row.origin,
      expiry_date: row.expiry_date || "",
      manufacture_date: row.manufacture_date || "",
      branch_no: row.branch_no || "",
    };
    const extra = extraFieldError(input, type);
    if (extra) {
      res.status(400).json({ error: `${row.product_name} / ${row.batch_no}: ${extra}` });
      return;
    }
  }

  const date = balanceDate();
  const payloads = rows.map((row) => {
    const item: Record<string, string | number> = {
      org_reg_no: config.pmd.orgRegNo,
      org_type: type,
      origin: row.origin,
      item_type: "DEVICE",
      registration_no: row.registration_no,
      barcode: row.barcode,
      batch_no: row.batch_no,
      quantity: Number(row.quantity),
      unit_price: Number(row.unit_price),
    };
    if (row.branch_no) item.branch_no = row.branch_no;
    if (row.expiry_date) item.expiry_date = row.expiry_date;
    if (row.manufacture_date) item.manufacture_date = row.manufacture_date;
    return item;
  });

  const saved: SubmissionRecord[] = [];
  for (let offset = 0; offset < payloads.length; offset += CHUNK_SIZE) {
    const chunk = payloads.slice(offset, offset + CHUNK_SIZE);
    const countRows = await query<{ n: number }[]>(
      "SELECT COUNT(*)::int AS n FROM stock_submissions WHERE balance_date = $1",
      [date]
    );
    const sequence = (countRows[0]?.n || 0) + 1;
    const idempotencyKey = `org${config.pmd.orgRegNo}-stock-${date}-${sequence}`;

    const created = await query<SubmissionRecord[]>(
      `INSERT INTO stock_submissions (balance_date, idempotency_key, status, row_total, message)
       VALUES ($1, $2, 'PENDING', $3, '')
       RETURNING id, to_char(balance_date, 'YYYY-MM-DD') AS balance_date, idempotency_key,
                 remote_batch_id, status, row_total, message, created_at`,
      [date, idempotencyKey, chunk.length]
    );
    const submission = created[0];

    let remote: Awaited<ReturnType<typeof readBody>> = {};
    let httpOk = false;
    try {
      const response = await fetch(config.pmd.stockUrl, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": config.pmd.apiKey,
        },
        body: JSON.stringify({
          balance_date: date,
          idempotency_key: idempotencyKey,
          rows: chunk,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      remote = await readBody(response);
      httpOk = response.ok && remote.success !== false;
    } catch (err: unknown) {
      remote = { success: false, message: err instanceof Error ? err.message : "Холболт амжилтгүй" };
    }

    const remoteId = remote.data?.batch_id ?? remote.data?.id ?? null;
    const status = httpOk ? remote.data?.status || "RECEIVED" : "FAILED";
    const message = remote.message || (remote.data?.reused ? "Өмнөх илгээлт дахин ашиглагдсан" : "");

    const updated = await query<SubmissionRecord[]>(
      `UPDATE stock_submissions
       SET remote_batch_id = $1, status = $2, message = $3
       WHERE id = $4
       RETURNING id, to_char(balance_date, 'YYYY-MM-DD') AS balance_date, idempotency_key,
                 remote_batch_id, status, row_total, message, created_at`,
      [remoteId, status, message, submission.id]
    );
    saved.push(updated[0]);

    if (!httpOk) {
      res.status(502).json({
        error: message || "Цахим сан хүсэлтийг хүлээж аваагүй",
        submissions: saved,
      });
      return;
    }
  }

  res.json({ submissions: saved });
});

stockRoutes.post("/submissions/:id/refresh", authenticate, async (req: Request, res: Response) => {
  const configError = pmdConfigError();
  if (configError) {
    res.status(400).json({ error: configError });
    return;
  }

  const existing = await query<SubmissionRecord[]>(
    `SELECT id, to_char(balance_date, 'YYYY-MM-DD') AS balance_date, idempotency_key,
            remote_batch_id, status, row_total, message, created_at
     FROM stock_submissions WHERE id = $1`,
    [req.params.id]
  );
  const submission = existing[0];
  if (!submission) {
    res.status(404).json({ error: "Илгээлт олдсонгүй" });
    return;
  }
  if (!submission.remote_batch_id) {
    res.status(400).json({ error: "Энэ илгээлтэд төлөв шалгах дугаар алга" });
    return;
  }

  const url = `${config.pmd.stockUrl.replace(/\/$/, "")}/batches/${submission.remote_batch_id}`;
  let remote: Awaited<ReturnType<typeof readBody>> = {};
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: { "x-api-key": config.pmd.apiKey },
      signal: AbortSignal.timeout(30_000),
    });
    remote = await readBody(response);
    if (!response.ok || remote.success === false) {
      res.status(502).json({ error: remote.message || "Төлөв шалгахад алдаа гарлаа" });
      return;
    }
  } catch (err: unknown) {
    res.status(502).json({ error: err instanceof Error ? err.message : "Холболт амжилтгүй" });
    return;
  }

  const status = remote.data?.status || submission.status;
  const errorText = remote.data?.errors ? JSON.stringify(remote.data.errors).slice(0, 500) : submission.message;
  const updated = await query<SubmissionRecord[]>(
    `UPDATE stock_submissions SET status = $1, message = $2 WHERE id = $3
     RETURNING id, to_char(balance_date, 'YYYY-MM-DD') AS balance_date, idempotency_key,
               remote_batch_id, status, row_total, message, created_at`,
    [status, errorText, submission.id]
  );
  res.json({ submission: updated[0] });
});
