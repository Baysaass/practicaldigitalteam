# Гүйцэтгэлийн самбар (guitsetgel-web)

IT хэлтсийн ажлын гүйцэтгэлийн хяналт, үнэлгээний вэб. Jira-ийн бүх space-ийн task-уудыг **цаг бүр автоматаар** татаж Postgres-д хадгална. Хоёр хуудастай:

- **Хяналтын самбар** — авсан/хийсэн task, гүйцэтгэлийн хувь, хугацаандаа, SPI, CPI, хоцорсон task, өдөр тутмын график, зэрэглэлийн тархалт, ажилтан тус бүрийн дэлгэрэнгүй
- **Гүйцэтгэлийн үнэлгээ** — онооны карт, удирдлагын чанарын үнэлгээ (улирал бүрээр DB-д хадгална), үзүүлэлтийн жин, Excel (CSV) татах

Технологи: Next.js 16 (App Router, TypeScript), Tailwind CSS 4, shadcn/ui, Drizzle ORM + Postgres, Vercel Cron.

## Local дээр ажиллуулах

```bash
npm install
npm run db:seed-demo   # туршилтын өгөгдөл (заавал биш)
npm run dev            # http://localhost:3000
```

`DATABASE_URL` тохируулаагүй бол `.data/pglite` дотор embedded Postgres (PGlite) автоматаар үүсч, migration хийгдэнэ. Нэвтрэх нууц үг local дээр шаардлагагүй.

Жинхэнэ Jira-тай турших бол `.env.example`-г `.env.local` болгон хуулж бөглөөд, хуудсыг нээхэд татаж эхэлнэ.

## Vercel дээр байрлуулах

1. **Repo.** Энэ хавтсыг тусдаа GitHub repo болгож push хийнэ.
2. **Database.** Vercel → Storage (Marketplace) → **Neon Postgres** (эсвэл Supabase) нэмэхэд `DATABASE_URL` автоматаар тохирно.
3. **Migration** (нэг удаа, дараа нь schema өөрчлөгдөх бүрт):
   ```bash
   DATABASE_URL="postgres://…" npm run db:migrate
   ```
4. **Environment Variables** (Vercel → Project → Settings): `.env.example`-д байгаа бүгдийг бөглөнө. Заавал:
   `DATABASE_URL`, `JIRA_BASE_URL`, `JIRA_EMAIL`, `JIRA_API_TOKEN`, `DASHBOARD_USER`, `DASHBOARD_PASSWORD`, `CRON_SECRET` (урт санамсаргүй тэмдэгт мөр, жишээ нь `openssl rand -hex 32`).
   
   *Нэмэлт хамгаалалт (Зөвхөн дотоод сүлжээ/оффисоос хандах):*
   `ALLOWED_IPS`: Оффис эсвэл VPN-ийн гадаад статик IP хаягуудыг таслалаар зааглан оруулна (Жишээ: `202.131.233.10, 202.131.233.0/24`). Тохируулсан үед өөр сүлжээнээс орвол `403 Forbidden` алдаа зааж хаана. Хоосон орхивол зөвхөн Basic Auth ажиллана.
5. **Deploy.** Deploy хийсний дараа самбарыг нээхэд эхний өгөгдөл автоматаар татагдана.

### Автомат sync (гар товч байхгүй)

Гурван эх үүсвэрээс эхэлнэ:

1. **Самбар нээх үед** — сүүлийн оролдлогоос 1 цаг өнгөрсөн бол хуудсыг харуулсны дараа ард нь татна. Нээлттэй хуудас 5 минут тутамд өөрөө шинэчлэгдэнэ.
2. **GitHub Actions, цаг бүр** (`.github/workflows/jira-sync.yml`) — хэн ч самбар нээгээгүй үед. Repo → Settings → Secrets and variables → Actions → `CRON_SECRET` нэмнэ (Vercel дээрхтэй ижил утга).
3. **Vercel Cron, өдөр бүр 06:00 (Улаанбаатар)** (`vercel.json`) — нөөц.

2 ба 3 нь `/api/cron/jira-sync`-ийг `Authorization: Bearer $CRON_SECRET` толгойтой дуудна.

- Ихэвчлэн сүүлийн амжилттай татахаас хойш шинэчлэгдсэнийг (1 өдрийн давхцалтай) татна. 24 цагт нэг удаа (мөн эхний удаа, шүүлтүүр өөрчлөгдвөл) бүх түүхийг татна.
- Бүрэн татах үед Jira-д устсан эсвэл зөөгдсөн ажлыг DB-ээс хасна. `JIRA_SYNC_FILTER` тохируулсан, тухайн space-ээс юу ч ирээгүй, эсвэл нэг дор хэт олон (10%-аас их, 20-оос дээш) ажил алга болсон бол юу ч устгахгүй.
- Бүх түүхийг шууд дахин татах: `/api/cron/jira-sync?full=1`.
- Ажилтанд оноогдсон огноо, ажил эхэлсэн огноо, дахин нээгдсэн тоог changelog-оос тооцно.
- Нэг task хэд хэдэн sprint дамжсан бол бүгдэд нь тооцогдоно (`issue_sprints`).
- Татсан түүх `sync_runs` хүснэгтэд, сүүлийн төлөв navbar-д харагдана.

### Jira талбарын ID олох

Story Points болон Sprint талбарын ID байгууллага бүрт өөр байж болно:

```
GET https://company.atlassian.net/rest/api/3/field
```

Хариунаас `"name": "Story Points"` (эсвэл "Story point estimate") болон `"name": "Sprint"`-ийн `id`-г `JIRA_STORY_POINTS_FIELD`, `JIRA_SPRINT_FIELD`-д тавина.

## Бүтэц

```
src/
  app/
    page.tsx                  Хяналтын самбар
    evaluation/page.tsx       Гүйцэтгэлийн үнэлгээ
    actions.ts                Server actions: Jira татах, үнэлгээ/жин хадгалах
    api/cron/jira-sync/       Vercel Cron endpoint
  db/schema.ts                Хүснэгтүүд (sprints, issues, issue_sprints, manager_ratings, settings, sync_runs)
  lib/
    jira.ts                   Jira REST client (Cloud v3 / Server v2), changelog задлах
    sync.ts                   DB рүү upsert, incremental sync
    metrics.ts                Үзүүлэлт, оноо, зэрэглэлийн тооцоо
    data.ts                   Хуудсуудын өгөгдөл
  proxy.ts                    Basic Auth (cron-оос бусад бүх хуудас)
drizzle/                      SQL migration-ууд
scripts/seed-demo.ts          Туршилтын өгөгдөл
```

## Schema өөрчлөх

```bash
# src/db/schema.ts-г засаад
npm run db:generate   # drizzle/ дотор шинэ migration
npm run db:migrate    # DATABASE_URL-тай database-д хэрэгжүүлэх
```
