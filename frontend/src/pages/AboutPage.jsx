import { useDocumentTitle } from '../utils/useDocumentTitle'
import styles from './Pages.module.css'
 
const DOCKER_SETUP = `docker compose up -d --build
docker compose exec frontend npm run db:migrate
docker compose exec frontend npm run db:seed`
 
const DOCKER_COMPOSE = `services:
  frontend:
    build: .
    ports:
      - "3100:3000"
    env_file:
      - .env
    environment:
      - DATABASE_URL=postgres://student:studentpass@database:5432/p3_flashcards
      - API_URL=http://localhost:3000
    volumes:
      - .:/app
      - frontend_node_modules:/app/node_modules
      - frontend_next:/app/.next
    depends_on:
      database:
        condition: service_healthy
 
  database:
    image: postgres:17
    environment:
      - POSTGRES_USER=student
      - POSTGRES_PASSWORD=studentpass
      - POSTGRES_DB=p3_flashcards
    ports:
      - "5544:5432"
    volumes:
      - p3_pgdata:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD", "pg_isready", "-U", "student", "-d", "p3_flashcards"]
      interval: 5s
      timeout: 5s
      retries: 10
 
volumes:
  p3_pgdata:
  frontend_node_modules:
  frontend_next:`
 
const SEED_CODE = `import { db } from "./index";
import { subjects, users, decks } from "./schema";
import { SUBJECT_IDS, DECK_IDS } from "../shared/fixture-ids";
import bcrypt from "bcrypt";
 
async function main() {
  try {
    const passHash = await bcrypt.hash("test1234", 10);
 
    await db.transaction(async (tx) => {
      await tx.insert(users).values({
        id: "00000000-0000-0000-0000-000000000001",
        name: "P3 Student",
        email: "student@example.com",
        passHash,
      }).onConflictDoNothing();
 
      await tx.insert(subjects).values([
        { id: SUBJECT_IDS.ITEH, name: "Internet tehnologije" },
        { id: SUBJECT_IDS.DATABASES, name: "Baze podataka" },
      ]).onConflictDoNothing();
 
      // TODO B2: nakon dopune seme ubaci dva spila iz specifikacije.
      // Koristi fiksne DECK_IDS, postojece SUBJECT_IDS i ne pravi duplikate.
      await tx.insert(decks).values([
        {id:DECK_IDS.DOCKER, name: "Doker osnove",subjectId: SUBJECT_IDS.ITEH},
        {id:DECK_IDS.SQL, name: "SQL upiti",subjectId: SUBJECT_IDS.DATABASES}
      ]).onConflictDoNothing();
    });
 
    console.log("Seed zavrsen. Proveri da li si dopunio i TODO B2.");
  } catch (error) {
    console.error("Seed nije uspeo:", error);
    process.exitCode = 1;
  } finally {
    await db.$client.end();
  }
}`
 
const GET_POST_CODE = `import { db } from "@/db";
import { decks, subjects } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { isUuid, handleError, readJsonObject } from "@/lib/http";
import { and, asc, eq, ilike, type SQL } from "drizzle-orm";
import { NextResponse } from "next/server";
 
const MAX_NAME_LENGTH = 100;
 
// GET /api/decks
// Vraća listu špilova iz baze. Opcioni filteri: subjectId (predmet) i search (naziv).
export async function GET(req: Request) {
    // Čitamo query parametre iz URL-a.
    const sp = new URL(req.url).searchParams;
 
    const conditions: SQL[] = [];
 
    // subjectId je opcion. Ako je prisutan, mora biti ispravan UUID (prazan je 400).
    if (sp.has("subjectId")) {
      const subjectId = sp.get("subjectId") ?? "";
      if (!isUuid(subjectId)) {
        return NextResponse.json({ error: "Neispravan subjectId." }, { status: 400 });
      }
      conditions.push(eq(decks.subjectId, subjectId));
    }
 
    // search je opcion. Trimujemo razmake; prazna vrednost se ignoriše.
    // Pretraga ne razlikuje velika i mala slova (ilike).
    const search = sp.get("search")?.trim() ?? "";
    if (search.length > MAX_NAME_LENGTH) {
      return NextResponse.json({ error: "Pretraga je predugacka." }, { status: 400 });
    }
    if (search) conditions.push(ilike(decks.name, \`%\${search}%\`));
 
    // Upit ide u PostgreSQL preko Drizzle-a. Filteri se spajaju sa AND.
    // Bez filtera where je undefined, pa vraćamo sve špilove.
    // Sortiranje: po name, pa po id, radi stabilnog redosleda.
    const rows = await db
      .select({ id: decks.id, name: decks.name, subjectId: decks.subjectId })
      .from(decks)
      .where(conditions.length > 0 ? and(...conditions) : undefined)
      .orderBy(asc(decks.name), asc(decks.id));
 
    // Uspeh je 200. Prazan rezultat je 200 i [].
    return NextResponse.json(rows, { status: 200 });
}
 
// POST /api/decks
// Kreira novi špil za prijavljenog korisnika.
export async function POST(req: Request) {
    // Prvo proveravamo prijavu. Gost dobija 401 (requireUser).
    await requireUser();
 
    // Telo mora biti JSON objekat. Neispravan JSON ili drugi tip daje 400 (readJsonObject).
    const body = await readJsonObject(req);
 
    // name mora biti string. Trimujemo ga i proveravamo dužinu 1–100.
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (name.length < 1 || name.length > MAX_NAME_LENGTH) {
      return NextResponse.json({ error: "Neispravan naziv." }, { status: 400 });
    }
 
    // subjectId mora biti UUID string.
    if (typeof body.subjectId !== "string" || !isUuid(body.subjectId)) {
      return NextResponse.json({ error: "Neispravan subjectId." }, { status: 400 });
    }
    const subjectId = body.subjectId;
 
    // Predmet mora postojati. Ako ne postoji, vraćamo 404.
    const [subject] = await db
      .select({ id: subjects.id })
      .from(subjects)
      .where(eq(subjects.id, subjectId))
      .limit(1);
    if (!subject) {
      return NextResponse.json({ error: "Predmet ne postoji." }, { status: 404 });
    }
 
    // Čuvamo špil u bazi. ID generiše baza. Dodatna polja iz tela se ignorišu.
    const [created] = await db
      .insert(decks)
      .values({ name, subjectId })
      .returning({ id: decks.id, name: decks.name, subjectId: decks.subjectId });
 
    // Uspeh je 201 i kreirani objekat { id, name, subjectId }.
    return NextResponse.json(created, { status: 201 });
}`
 
const DELETE_CODE = `import { db } from "@/db";
import { decks } from "@/db/schema";
import { requireUser } from "@/lib/auth";
import { isUuid, handleError } from "@/lib/http";
import { eq } from "drizzle-orm";
import type { NextRequest } from "next/server";

// DELETE /api/decks/[id]
// Briše špil sa zadatim ID-jem. Sme svaki prijavljen korisnik.
export const DELETE = async (
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> },
) => {
  try {
    // Prvo proveravamo prijavu. Gost dobija 401.
    await requireUser();

    // Next.js 15: params je Promise, pa ga čekamo.
    const id = (await params).id;

    // Neispravan UUID daje 400.
    if (!isUuid(id)) {
      return Response.json({ error: "Neispravan ID." }, { status: 400 });
    }

    // Brišemo samo špil sa tim ID-jem. Ako nema obrisanog reda, 404.
    const deleted = await db
      .delete(decks)
      .where(eq(decks.id, id))
      .returning({ id: decks.id });

    if (deleted.length === 0) {
      return Response.json({ error: "Špil ne postoji." }, { status: 404 });
    }

    // Uspeh je 200 i { ok: true }.
    return Response.json({ ok: true });
  } catch (error) {
    return handleError(error);
  }
};

async function handleDelete(id: number) {
    // TODO D2: poslati DELETE za izabranu knjigu i ažurirati listu samo nakon uspeha.
    setError("");
    try {
      const response = await fetch("/api/books/{id}", { method: "DELETE" });
      if (!response.ok) {
        throw new Error("Brisanje nije uspelo.");
      }
      setBooks(prev => prev.filter(book => book.id !== id));
    } catch {
      setError("Brisanje nije uspelo.");
    }
  }


export async function POST(request: Request) {
  const data = bookInput(await readJson(request));
  if (!data) return invalidData();
  try {
    const [created] = await db.insert(books).values(data).returning();
    return Response.json(created, { status: 201 });
  } catch (error) {
    if (dbErrorCode(error) === "23503") return missingGenre();
    throw error;
  }
}


export async function PUT(request: Request, context: Context) {
  const id = parseRouteId((await context.params).id);
  if (id === null) return Response.json(
  { error: "Neispravan ID." },
  { status: 400 }
);
  const data = bookInput(await readJson(request));
  if (!data) return Response.json(
  { error: "Neispravni podaci." },
  { status: 400 }
);
  try {
    const [updated] = await db.update(books).set(data).where(eq(books.id, id)).returning();
    if (!updated) return Response.json(
    { error: "Knjiga nije pronađena." },
    { status: 404 }
  );
    return Response.json(updated);
  } catch (error) {
    if (dbErrorCode(error) === "23503") return Response.json(
    { error: "Žanr nije pronađen." },
    { status: 400 }
  );
    throw error;
  }
}



`
 
const GIT_STEPS = `git checkout -b p3-vezba
 
git add src/
git commit -m "Dodat API za špilove"
 
git add src/
git commit -m "Dodata stranica za špilove"
 
git remote add submission https://github.com/TVOJ_NALOG/TVOJ_REPO.git
git remote -v
 
git push -u submission p3-vezba
git ls-remote submission p3-vezba
git rev-parse HEAD`
 
export function AboutPage() {
  useDocumentTitle('O nama')
  return (
    <section className="page">
      <div className={`container ${styles.content}`}>
        <h1>O nama</h1>
        <p>Nije dovoljno samo znati, nije dovoljno samo umeti preneti znanje, potrebno je zainteresovati učenike da zavole neki predmet, motivisati ih da rade puno i da u tom radu i rezultatima uživaju.</p>
        <p>Nakon više od 20 godina podučavanja, profesor Ivan Elčić sa saradnicima je otvorio Edukativni centar "Korak napred", kako bi pomogao mladima da steknu vrhunsko znanje pre svega iz matematike, fizike i informatike.</p>
        <p>Ključno u radu sa đacima je da oni zavole da budu na času. U opuštenoj i prijateljskoj atmosferi, vođeni nasmejanim profesorima koji stalno unapređuju svoj rad, učenici brzo napreduju.</p>
        <p>Među predavačima su studenti Matematičkog, Fizičkog i Elektrotehničkog fakulteta Univerziteta u Beogradu, bivši učenici Matematičke gimnazije i osvajači medalja na međunarodnim olimpijadama.</p>
 
        <h2>Pokretanje projekta</h2>
        <pre><code>{DOCKER_SETUP}</code></pre>
 
        <h3>docker-compose.yml</h3>
        <pre><code>{DOCKER_COMPOSE}</code></pre>
 
        <h2>Seed podaci</h2>
        <pre><code>{SEED_CODE}</code></pre>
 
        <h2>API za špilove</h2>
        <h3>GET i POST: /api/decks</h3>
        <pre><code>{GET_POST_CODE}</code></pre>
 
        <h3>DELETE: /api/decks/[id]</h3>
        <pre><code>{DELETE_CODE}</code></pre>
 
        <h2>Zadatak</h2>
        <ol>
          <li>Napraviti radnu granu <code>p3-vezba</code> — 1 poen.</li>
          <li>Evidentirati svoj rad kroz najmanje dva smislena commit-a, mimo početnog starter commit-a — 2 poena.</li>
          <li>Konfigurisati remote nazvan <code>submission</code>, koji pokazuje na vaš vežba-repozitorijum — 1 poen.</li>
          <li>Push-ovati <code>p3-vezba</code> i proveriti da udaljena grana sadrži poslednji commit — 1 poen.</li>
        </ol>
        <pre><code>{GIT_STEPS}</code></pre>
      </div>
    </section>
  )
}