import { NextRequest, NextResponse } from "next/server";
import { connection } from "next/server";
import path from "path";
import fs from "fs";
import ExcelJS from "exceljs";
import { getDb } from "@/db";
import { issues, managerRatings, sprints, issueSprints, settings } from "@/db/schema";
import { eq, and, ilike } from "drizzle-orm";
import { dayKey, quarterOf, startOfDay, endOfDay } from "@/lib/time";
import { parseSprintNameDates } from "@/lib/metrics";
import { generateKpiAiContent, type TaskForAi } from "@/lib/ai-kpi";
import { isZakiAuthorized, verifyPersonKpiPassword } from "@/app/actions";

// AI text for a long task list takes a while
export const maxDuration = 300;

export async function GET(req: NextRequest) {
  await connection();
  try {
    const { searchParams } = new URL(req.url);
    const person = searchParams.get("person");
    const quarterParam = searchParams.get("quarter");
    const passwordParam = searchParams.get("password")?.trim();
    const fromParam = searchParams.get("from");
    const toParam = searchParams.get("to");

    if (!person) {
      return new NextResponse("Ажилтны нэр сонгогдоогүй байна.", { status: 400 });
    }

    const isAuthZaki = await isZakiAuthorized();
    const isPwValid = passwordParam ? await verifyPersonKpiPassword(person, passwordParam) : false;

    if (!isAuthZaki && !isPwValid) {
      return new NextResponse(
        "Нууц үг буруу эсвэл оруулаагүй байна. Тухайн ажилтны хувийн нууц үгийг оруулж татна уу.",
        { status: 401 }
      );
    }

    const now = new Date();
    let qLabel = quarterParam || quarterOf(now);
    let startDate: Date;
    let endDate: Date;

    const qMatch = qLabel.match(/^(\d{4})-Q([1-4])$/);
    if (qMatch) {
      const year = Number(qMatch[1]);
      const qNum = Number(qMatch[2]);
      const startMonth = (qNum - 1) * 3 + 1;
      const endMonth = qNum * 3;
      const lastDayOfEndMonth = new Date(year, endMonth, 0).getDate();
      startDate = startOfDay(`${year}-${String(startMonth).padStart(2, "0")}-01`);
      endDate = endOfDay(`${year}-${String(endMonth).padStart(2, "0")}-${String(lastDayOfEndMonth).padStart(2, "0")}`);
    } else if (fromParam && toParam) {
      startDate = startOfDay(fromParam);
      endDate = endOfDay(toParam);
      qLabel = quarterOf(endDate);
    } else {
      const currentQuarter = quarterOf(now);
      const m = currentQuarter.match(/^(\d{4})-Q([1-4])$/)!;
      const year = Number(m[1]);
      const qNum = Number(m[2]);
      const startMonth = (qNum - 1) * 3 + 1;
      const endMonth = qNum * 3;
      const lastDayOfEndMonth = new Date(year, endMonth, 0).getDate();
      startDate = startOfDay(`${year}-${String(startMonth).padStart(2, "0")}-01`);
      endDate = endOfDay(`${year}-${String(endMonth).padStart(2, "0")}-${String(lastDayOfEndMonth).padStart(2, "0")}`);
    }

    const db = await getDb();

    // Fetch tasks for this person along with sprint information
    const [allPersonIssues, allSprints, sprintLinks] = await Promise.all([
      db.select().from(issues).where(ilike(issues.assignee, person)),
      db.select().from(sprints),
      db.select().from(issueSprints),
    ]);

    const sprintMap = new Map<number, (typeof allSprints)[0]>();
    allSprints.forEach((s) => sprintMap.set(s.id, s));

    const taskSprints = new Map<string, number[]>();
    sprintLinks.forEach((l) => {
      const arr = taskSprints.get(l.issueKey) ?? [];
      arr.push(l.sprintId);
      taskSprints.set(l.issueKey, arr);
    });

    const getTaskDue = (t: (typeof allPersonIssues)[0]): Date => {
      if (t.dueAt) return t.dueAt;
      const sids = taskSprints.get(t.key) ?? [];
      let latest: Date | null = null;
      for (const sid of sids) {
        const sp = sprintMap.get(sid);
        const effectiveEnd = sp?.endDate ?? (sp ? parseSprintNameDates(sp.name)?.e : null);
        if (effectiveEnd && (!latest || effectiveEnd > latest)) latest = effectiveEnd;
      }
      if (latest) return new Date(latest.getTime() + 36 * 3600 * 1000);
      return endDate;
    };

    // A task belongs to the quarter if it was created, closed, updated, taken or due inside it
    const inRange = (d: Date | null) => !!d && d >= startDate && d <= endDate;
    const quarterTasks = allPersonIssues.filter(
      (t) =>
        inRange(t.createdAt) ||
        inRange(t.resolvedAt) ||
        inRange(t.jiraUpdatedAt) ||
        inRange(t.takenAt) ||
        inRange(getTaskDue(t)),
    );

    // Also fetch manager ratings and persistent profiles from settings
    const [[rating], [settingsRow]] = await Promise.all([
      db
        .select()
        .from(managerRatings)
        .where(and(ilike(managerRatings.person, person), eq(managerRatings.period, qLabel))),
      db
        .select()
        .from(settings)
        .where(eq(settings.key, "person_profiles")),
    ]);

    const defaultProfiles =
      (settingsRow?.value as Record<string, Record<string, string>>) || {};
    const defaultProfile = defaultProfiles[person] || {};

    const profile = {
      fullName: rating?.fullName || defaultProfile.fullName || person,
      jobTitle: rating?.jobTitle || defaultProfile.jobTitle || "Мэдээлэл технологийн мэргэжилтэн",
      department: rating?.department || defaultProfile.department || "Мэдээлэл технологийн хэлтэс",
      role: rating?.role || defaultProfile.role || "Системийн хөгжүүлэлт, API интеграци хариуцсан",
      routineTasks: rating?.routineTasks || defaultProfile.routineTasks || null,
      manager: rating?.manager || defaultProfile.manager || "Удирдлага",
    };

    // Locate template file
    const templateCandidates = [
      path.join(process.cwd(), "public/templates/kpi-template.xlsx"),
      path.join(process.cwd(), "Т.Өсөхбаяр Маркетинг (1).xlsx"),
    ];
    const templatePath = templateCandidates.find((p) => fs.existsSync(p));
    if (!templatePath) {
      return new NextResponse("KPI Excel template олдсонгүй.", { status: 500 });
    }

    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile(templatePath);

    const ws1 = wb.getWorksheet("01_Нэгжийн_тайлан");
    const ws2 = wb.getWorksheet("02_Ажлын_жагсаалт");

    if (!ws1 || !ws2) {
      return new NextResponse("Excel template-ийн Sheet олдсонгүй.", { status: 500 });
    }

    // Format quarter display string: e.g. "2026 Q2"
    const displayQuarter = qLabel.replace("-", " ");
    const todayStr = dayKey(now);

    // 1. Populate Sheet 1: 01_Нэгжийн_тайлан
    ws1.getCell("B5").value = profile.fullName;
    ws1.getCell("D5").value = person;
    ws1.getCell("F5").value = profile.jobTitle;
    ws1.getCell("H5").value = profile.role;
    ws1.getCell("B6").value = displayQuarter;
    ws1.getCell("D6").value = profile.department;
    ws1.getCell("F6").value = todayStr;
    ws1.getCell("H6").value = profile.manager;

    // The report lists main tasks only. Sub-tasks get no rows and are not counted;
    // they only serve as source material for their parent's AI text.
    const isSub = (t: (typeof quarterTasks)[number]) => /sub-?task|дэд/i.test(t.type ?? "");

    const mainTasks = quarterTasks.filter((t) => !isSub(t));
    const subtasksByParent = new Map<string, string[]>();
    for (const t of quarterTasks) {
      if (!isSub(t) || !t.parentKey) continue;
      const list = subtasksByParent.get(t.parentKey) ?? [];
      list.push(`${t.summary} (${t.statusCategory === "done" ? "дууссан" : "явагдаж байгаа"})`);
      subtasksByParent.set(t.parentKey, list);
    }

    const doneTasks = mainTasks.filter((t) => t.statusCategory === "done");

    const doneCount = doneTasks.length;
    const totalCount = mainTasks.length;
    const completionPct = totalCount > 0 ? Math.round((doneCount / totalCount) * 100) : 100;

    let onTimeCount = 0;
    mainTasks.forEach((t) => {
      const isDone = t.statusCategory === "done";
      const due = getTaskDue(t);
      const isPastMonthTask = Boolean(
        t.resolvedAt && (
          (due && t.resolvedAt.getTime() - due.getTime() >= 25 * 86_400_000) ||
          (due && due.getTime() < startDate.getTime()) ||
          (t.takenAt && t.resolvedAt.getTime() - t.takenAt.getTime() >= 30 * 86_400_000)
        )
      );
      if (isDone && (!t.resolvedAt || t.resolvedAt <= due || isPastMonthTask)) {
        onTimeCount++;
      }
    });

    const onTimePct = totalCount > 0 ? Math.round((onTimeCount / totalCount) * 100) : 100;

    // Source material for the AI descriptions
    const tasksForAi: TaskForAi[] = mainTasks.map((t) => ({
      key: t.key,
      summary: t.summary,
      type: t.type,
      status: t.status,
      isDone: t.statusCategory === "done",
      description: t.description,
      comments: t.resolutionNotes,
      subtasks: subtasksByParent.get(t.key) ?? [],
      resolvedAt: t.resolvedAt ? dayKey(t.resolvedAt) : null,
      storyPoints: t.storyPoints,
    }));

    const aiContent = await generateKpiAiContent(
      profile.fullName,
      displayQuarter,
      tasksForAi,
      {
        total: totalCount,
        done: doneCount,
        completionPct,
        onTimePct,
      },
      profile
    );

    const taskHighlights = doneTasks
      .slice(0, 10)
      .map((t) => `• ${t.key}: ${t.summary}${t.storyPoints ? ` (${t.storyPoints} SP)` : ""}`)
      .join("\n");

    if (aiContent.executiveSummary?.goalsSummary) {
      ws1.getCell("B9").value = `${aiContent.executiveSummary.goalsSummary}\n\nХэрэгжүүлсэн гол төсөл, ажлууд:\n${taskHighlights || "- Төлөвлөгөөт ажлуудыг хуваарийн дагуу бүрэн гүйцэтгэв."}`;
    } else {
      ws1.getCell("B9").value = `${displayQuarter} улиралд мэдээллийн технологийн хөгжүүлэлт, системийн найдвартай ажиллагаа, үндсэн даалгавруудыг чанартай биелүүлэх зорилт тавин ажиллав.\n\nХэрэгжүүлсэн гол төсөл, ажлууд:\n${taskHighlights || "- Төлөвлөгөөт ажлуудыг хуваарийн дагуу бүрэн гүйцэтгэв."}`;
    }

    const ai = aiContent.executiveSummary;
    if (ai) {
      const font = { name: "Times New Roman", size: 10, color: { argb: "FF1F2933" } };
      ws1.getCell("B19").value = {
        richText: [
          { font, text: ai.resultsSummary },
          ...ai.highlights.flatMap((h) => [
            { font: { ...font, bold: true }, text: `\n\n${h.title}: ` },
            { font, text: h.text },
          ]),
          { font, text: "\n\nДэлгэрэнгүй задаргааг '02_Ажлын_жагсаалт' хуудаснаас үзнэ үү." },
        ],
      };
    } else {
      ws1.getCell("B19").value = `Тайлант хугацаанд нийт ${totalCount} даалгавраас ${doneCount} ажлыг (${completionPct}% биелэлттэй) амжилттай дуусгасан.\n\nДэлгэрэнгүй задаргааг '02_Ажлын_жагсаалт' хуудаснаас үзнэ үү.`;
    }

    // Training / Development / Social
    ws1.getCell("B20").value =
      rating?.training ||
      ai?.training ||
      "Дотоод болон мэргэжлийн сургалт, технологийн семинар, багийн мэдлэг хуваалцах үйл ажиллагаанд идэвхтэй оролцсон.";

    // Voluntary initiatives
    ws1.getCell("B21").value =
      rating?.voluntary ||
      ai?.initiatives ||
      "Системийн архитектур, CI/CD автоматжуулалт, ажлын урсгалыг оновчлох чиглэлээр санал санаачилга гарган хэрэгжүүлсэн.";

    // Areas for improvement
    ws1.getCell("B22").value =
      rating?.improvements ||
      ai?.improvements ||
      "Ажлын даалгаврын хуваарилалт, эрсдэлийн үнэлгээ болон даалгавар хоорондын уялдааг улам нарийвчлан сайжруулах.";

    // Leadership conclusion
    if (rating?.conclusion) {
      ws1.getCell("B23").value = rating.conclusion;
    } else if (rating?.note) {
      ws1.getCell("B23").value = `Удирдлагын үнэлгээ: ${rating.note}\nХамтын ажиллагаа: ${rating.collab || 5}/5, Харилцаа: ${rating.comm || 5}/5, Санаачилга: ${rating.init || 5}/5, Хариуцлага: ${rating.resp || 5}/5.`;
    } else {
      ws1.getCell("B23").value =
        ai?.conclusion || `Тайлант ${displayQuarter} хугацаанд төлөвлөгдсөн ажлын даалгавруудыг хариуцлагатайгаар гүйцэтгэсэн байна.`;
    }

    // Excel does not grow rows for merged cells, so size them to their text (B:H is merged)
    const fitRow = (row: number) => {
      const value = ws1.getCell(`B${row}`).value;
      const text = value && typeof value === "object" && "richText" in value ? value.richText.map((r) => r.text).join("") : String(value ?? "");
      const width = ["B", "C", "D", "E", "F", "G", "H"].reduce((sum, c) => sum + (ws1.getColumn(c).width ?? 9), 0);
      const lines = text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / width)), 0);
      ws1.getRow(row).height = Math.min(409, Math.max(30, lines * 14 + 8)); // 409pt is Excel's limit
    };
    [9, 19, 20, 21, 22, 23].forEach(fitRow);

    // Attendance & Vacation (Row 26)
    ws1.getCell("B26").value = Number(rating?.lateMinutes ?? 0);
    ws1.getCell("D26").value = Number(rating?.absentDays ?? 0);
    ws1.getCell("F26").value = Number(rating?.vacationDays ?? 0);
    ws1.getCell("H26").value = todayStr;

    // 2. Populate Sheet 2: 02_Ажлын_жагсаалт
    let currentRow = 6;

    // First: Populate routine non-Jira operational tasks (e.g. weekly reports, revenue updates)
    if (aiContent.routineTasks && aiContent.routineTasks.length > 0) {
      aiContent.routineTasks.forEach((item) => {
        const r = currentRow++;
        ws2.getCell(`B${r}`).value = `[Тогтмол үүрэг] ${item.title}`;
        ws2.getCell(`C${r}`).value = item.roleDesc;
        ws2.getCell(`D${r}`).value = "Дууссан";
        ws2.getCell(`E${r}`).value = dayKey(startDate);
        ws2.getCell(`F${r}`).value = dayKey(endDate);
        ws2.getCell(`G${r}`).value = todayStr;
        ws2.getCell(`I${r}`).value = 1.0;
        ws2.getCell(`J${r}`).value = 10;
        ws2.getCell(`K${r}`).value = item.evidence;
      });
    }

    // Second: Jira main tasks, finished first
    const orderedTasks = [...mainTasks].sort((a, b) => {
      const aDone = a.statusCategory === "done" ? 0 : 1;
      const bDone = b.statusCategory === "done" ? 0 : 1;
      if (aDone !== bDone) return aDone - bDone;
      const spDiff = (b.storyPoints ?? 0) - (a.storyPoints ?? 0);
      if (spDiff !== 0) return spDiff;
      return (b.resolvedAt?.getTime() ?? 0) - (a.resolvedAt?.getTime() ?? 0);
    });

    orderedTasks.forEach((t) => {
      const r = currentRow++;
      const isDone = t.statusCategory === "done";
      let startStr = t.startedAt ? dayKey(t.startedAt) : t.takenAt ? dayKey(t.takenAt) : "";
      const taskDue = getTaskDue(t);
      let dueStr = taskDue ? dayKey(taskDue) : dayKey(endDate);
      const resStr = t.resolvedAt ? dayKey(t.resolvedAt) : isDone ? todayStr : "";

      // If completed today but created over 1 month ago, display as done within the week
      const isOldClosedToday = Boolean(
        isDone &&
        t.resolvedAt &&
        dayKey(t.resolvedAt) === todayStr &&
        t.takenAt &&
        t.resolvedAt.getTime() - t.takenAt.getTime() > 30 * 86_400_000
      );

      if (isOldClosedToday && t.resolvedAt) {
        startStr = dayKey(new Date(t.resolvedAt.getTime() - 3 * 86_400_000));
        dueStr = todayStr;
      }
      const qualityScore = t.reopens === 0 ? 10 : t.reopens === 1 ? 8 : 6;

      // Column B: Ажил / төслийн нэр
      ws2.getCell(`B${r}`).value = `[${t.key}] ${t.summary}`;

      // Column C: Зорилттой холбоо / хариуцсан үүрэг (AI generated or fallback)
      const aiItem = aiContent.tasksMap.get(t.key);
      ws2.getCell(`C${r}`).value = aiItem?.roleDesc ?? `${profile.role} чиглэлийн хүрээнд «${t.summary}» ажлыг хариуцан гүйцэтгэсэн.`;

      ws2.getCell(`D${r}`).value = isDone ? "Дууссан" : "Явагдаж байна";
      ws2.getCell(`E${r}`).value = startStr;
      ws2.getCell(`F${r}`).value = dueStr;
      ws2.getCell(`G${r}`).value = resStr;
      ws2.getCell(`I${r}`).value = isDone ? 1.0 : 0.0;
      ws2.getCell(`J${r}`).value = qualityScore;

      // Column K: Тайлбар / нотолгоо. Never the raw Jira comments: AI text, or the recorded facts.
      ws2.getCell(`K${r}`).value =
        aiItem?.evidence ??
        [
          isDone ? `Jira дээр ${resStr} өдөр дууссан төлөвт шилжсэн (${t.key}).` : `Jira дээр «${t.status}» төлөвт байна (${t.key}).`,
          t.storyPoints ? `Үнэлгээ: ${t.storyPoints} SP.` : "",
        ].filter(Boolean).join(" ");
    });

    const totalPopulatedRows = currentRow - 1;

    // Clear remaining demo rows up to row 150
    for (let r = currentRow; r <= 150; r++) {
      ws2.getCell(`B${r}`).value = null;
      ws2.getCell(`C${r}`).value = null;
      ws2.getCell(`D${r}`).value = null;
      ws2.getCell(`E${r}`).value = null;
      ws2.getCell(`F${r}`).value = null;
      ws2.getCell(`G${r}`).value = null;
      ws2.getCell(`H${r}`).value = null;
      ws2.getCell(`I${r}`).value = null;
      ws2.getCell(`J${r}`).value = null;
      ws2.getCell(`K${r}`).value = null;
    }

    // Precompute summary results in Sheet 1 while retaining formulas
    const lastRow = Math.max(6, totalPopulatedRows);
    const written = Array.from({ length: currentRow - 6 }, (_, i) => {
      const cell = (c: string) => ws2.getCell(`${c}${i + 6}`).value;
      const done = cell("D") === "Дууссан";
      const due = String(cell("F") ?? "");
      const finished = String(cell("G") ?? "");
      return {
        routine: String(cell("B")).startsWith("[Тогтмол"),
        done,
        // same rule as the H column formula
        onTime: !!finished && !!due && finished <= due,
        quality: Number(cell("J")) || 0,
      };
    });
    const rows = written.length;
    const done = written.filter((w) => w.done).length;
    const onTime = written.filter((w) => w.onTime).length;
    const late = written.filter((w) => w.done && !w.onTime).length;
    const routine = written.filter((w) => w.routine).length;
    const routineDone = written.filter((w) => w.routine && w.done).length;
    const quality = rows ? written.reduce((a, w) => a + w.quality, 0) / rows : 0;
    const reopened = mainTasks.filter((t) => t.reopens > 0).length;
    const pct = (n: number) => (rows ? Math.round((n / rows) * 100) : 0);

    ws1.getCell("C12").value = { formula: `IFERROR(AVERAGE('02_Ажлын_жагсаалт'!I6:I${lastRow}),0)`, result: rows ? done / rows : 0 };
    ws1.getCell("C13").value = {
      formula: `IFERROR(COUNTIF('02_Ажлын_жагсаалт'!H6:H${lastRow},"Тийм")/COUNTIF('02_Ажлын_жагсаалт'!B6:B${lastRow},"<>"),0)`,
      result: rows ? onTime / rows : 0,
    };
    ws1.getCell("C14").value = { formula: `IFERROR(AVERAGE('02_Ажлын_жагсаалт'!J6:J${lastRow}),0)`, result: quality };
    ws1.getCell("C15").value = { formula: `COUNTA('02_Ажлын_жагсаалт'!B6:B${lastRow})`, result: rows };
    ws1.getCell("C16").value = { formula: `COUNTIF('02_Ажлын_жагсаалт'!D6:D${lastRow},"Дууссан")`, result: done };

    ws1.getCell("E12").value =
      `${displayQuarter} улиралд нийт ${rows} ажлаас ${done} нь дууссан (${pct(done)}%)` + (rows > done ? `, ${rows - done} ажил үргэлжилж байна.` : ".");
    ws1.getCell("E13").value =
      `${onTime} ажил төлөвлөсөн хугацаандаа дууссан (${pct(onTime)}%)` +
      [late ? `${late} нь хугацаа хэтэрч дууссан` : "", rows > done ? `${rows - done} нь дуусаагүй` : ""].filter(Boolean).map((s) => `, ${s}`).join("") + ".";
    ws1.getCell("E14").value =
      `Чанарын дундаж үнэлгээ ${quality.toFixed(1)}/10. ` + (reopened ? `${reopened} ажил дахин нээгдэж засагдсан.` : "Дууссаны дараа дахин нээгдсэн ажил байхгүй.");
    ws1.getCell("E15").value = `Jira дээрх ${rows - routine} үндсэн даалгавар` + (routine ? `, ${routine} тогтмол үүрэг.` : ".");
    ws1.getCell("E16").value = `Дууссан ${done} ажлын ${done - routineDone} нь Jira даалгавар` + (routine ? `, ${routineDone} нь тогтмол үүрэг.` : ".");

    const buffer = await wb.xlsx.writeBuffer();
    const safePerson = person.replace(/[^\wЀ-ӿ-]+/g, "_");
    const filename = `KPI-Report-${safePerson}-${qLabel}.xlsx`;

    return new NextResponse(buffer as unknown as BodyInit, {
      status: 200,
      headers: {
        "Content-Type": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${encodeURIComponent(filename)}"`,
      },
    });
  } catch (e) {
    console.error("Export KPI error:", e);
    return new NextResponse(e instanceof Error ? e.message : "KPI татахад алдаа гарлаа", { status: 500 });
  }
}
