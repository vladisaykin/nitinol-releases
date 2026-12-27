// Валидатор проверяет минимальную структуру переносимого экспорта или образа.
// Содержимое базы данных и полнота вложений не проверяются.
//
//   node scripts/validate-vault.mjs <vault.zip | распакованный-каталог>
//
import {
  close as fsClose,
  createWriteStream,
  existsSync,
  fstat as fsFstat,
  mkdtempSync,
  open as fsOpen,
  read as fsRead,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { mkdir, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import yauzl from 'yauzl'
import { z } from 'zod'

const IFMT = 0xf000
const IFDIR = 0x4000
const IFLNK = 0xa000
const RANGE_CHUNK_BYTES = 64 * 1024

/** Версии формата, которые этот валидатор умеет открывать. */
const SUPPORTED_VERSIONS = [1]

const ManifestSchema = z.object({
  format: z.literal('nitinol-vault'),
  version: z.number().int().positive(),
  app: z.string(),
  createdAt: z.string(),
  scope: z.enum(['full', 'project']),
  counts: z.object({
    projects: z.number().int().nonnegative(),
    items: z.number().int().nonnegative(),
  }),
})

// Зашифрованный образ хранилища — непрозрачен (БД зашифрована). Валидируем manifest + структуру
// (БД на месте, keyfile присутствует ⟺ encrypted), НЕ декодируя БД (валидатор без native-deps).
const IMAGE_SUPPORTED_VERSIONS = [1]
const ImageManifestSchema = z.object({
  format: z.literal('nitinol-vault-image'),
  version: z.number().int().positive(),
  app: z.string(),
  createdAt: z.string(),
  encrypted: z.boolean(),
  schemaVersion: z.number().int().nonnegative(),
  hasRecovery: z.boolean(),
  counts: z.object({
    projects: z.number().int().nonnegative(),
    items: z.number().int().nonnegative(),
    versions: z.number().int().nonnegative(),
    attachments: z.number().int().nonnegative(),
    itemFiles: z.number().int().nonnegative(),
    trashed: z.number().int().nonnegative(),
    chatMessages: z.number().int().nonnegative(),
  }),
})

// Структурная проверка обёртки MK (WrappedKey) без декодирования ключей: scrypt-параметры +
// base64-поля непусты.
function wrapValid(w) {
  return (
    w != null &&
    typeof w === 'object' &&
    w.v === 1 &&
    w.kdf === 'scrypt' &&
    // Как в приложении, n/r/p > 0. Base64-валидность
    // полей приложение НЕ проверяет (z.string().min(1)) — здесь тоже не строже, иначе отвергли бы
    // валидный для app keyfile.
    Number.isInteger(w.n) &&
    w.n > 0 &&
    Number.isInteger(w.r) &&
    w.r > 0 &&
    Number.isInteger(w.p) &&
    w.p > 0 &&
    typeof w.salt === 'string' &&
    w.salt.length > 0 &&
    typeof w.iv === 'string' &&
    w.iv.length > 0 &&
    typeof w.tag === 'string' &&
    w.tag.length > 0 &&
    typeof w.ct === 'string' &&
    w.ct.length > 0
  )
}

// null — keyfile отсутствует/повреждён/нет валидной password-обёртки; иначе {hasRecovery}.
// recovery — optional (как WrappedKeySchema.optional() в app): отсутствует ЛИБО валидна. Present-
// but-invalid → весь keyfile приложение отвергнет (KeyfileSchema.safeParse fail) → образ не открыть,
// поэтому и валидатор считает keyfile повреждённым, а не «recovery просто нет».
function readKeyfileInfo(path) {
  try {
    const kf = JSON.parse(readFileSync(path, 'utf-8'))
    if (kf?.v !== 1 || !kf.wraps || !wrapValid(kf.wraps.password)) return null
    const hasRecoveryKey = kf.wraps.recovery !== undefined
    if (hasRecoveryKey && !wrapValid(kf.wraps.recovery)) return null
    return { hasRecovery: hasRecoveryKey }
  } catch {
    return null
  }
}

function validateImageDir(dir, rawManifest) {
  const errors = []
  const parsed = ImageManifestSchema.safeParse(rawManifest)
  if (!parsed.success) {
    return {
      ok: false,
      errors: [`manifest.json (образ) невалиден: ${parsed.error.issues[0].message}`],
      summary: { kind: 'image', version: null },
    }
  }
  const manifest = parsed.data
  if (!IMAGE_SUPPORTED_VERSIONS.includes(manifest.version)) {
    errors.push(`версия образа ${manifest.version} не поддерживается`)
  }
  const dbPath = join(dir, 'nitinol-cache.db')
  if (!existsSync(dbPath) || !statSync(dbPath).isFile()) {
    errors.push('nitinol-cache.db отсутствует в образе (или не файл)')
  }
  const keyfilePath = join(dir, 'storage-keys.json')
  const hasKeyfile = existsSync(keyfilePath)
  if (manifest.encrypted) {
    if (!hasKeyfile) {
      errors.push('encrypted образ без storage-keys.json — не открыть на другой машине')
    } else {
      const info = readKeyfileInfo(keyfilePath)
      if (!info) {
        errors.push(
          'storage-keys.json повреждён (нет валидной обёртки MK под паролем) — восстановление невозможно',
        )
      } else if (info.hasRecovery !== manifest.hasRecovery) {
        errors.push(
          `manifest.hasRecovery=${manifest.hasRecovery} не совпадает с keyfile (recovery-обёртка ${info.hasRecovery ? 'есть' : 'отсутствует'})`,
        )
      }
    }
  } else {
    if (hasKeyfile) errors.push('незашифрованный образ не должен нести storage-keys.json')
    // recovery-обёртка не может существовать без keyfile → hasRecovery:true противоречит encrypted:false.
    if (manifest.hasRecovery) errors.push('незашифрованный образ не может иметь hasRecovery:true')
  }
  // БД намеренно НЕ декодируется — валидатор проверяет контейнер, не содержимое.
  return {
    ok: errors.length === 0,
    errors,
    summary: { kind: 'image', version: manifest.version, encrypted: manifest.encrypted },
  }
}

// Минимум, без которого данные не восстановить. passthrough() — лишние/новые
// поля допустимы, валидатор намеренно не знает всю схему приложения.
const ProjectSchema = z.object({ id: z.string().min(1), name: z.string() }).passthrough()
const ItemSchema = z
  .object({
    id: z.string().min(1),
    title: z.string(),
    type: z.string(),
    project_id: z.string().min(1),
  })
  .passthrough()
const ItemsFileSchema = z.object({ items: z.array(z.unknown()) })

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf-8'))
}

/** Валидирует РАСПАКОВАННЫЙ каталог дампа. Возвращает {ok, errors[], summary}. */
export function validateVaultDir(dir) {
  const errors = []
  let projects = 0
  let items = 0
  let manifest = null

  const manifestPath = join(dir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    errors.push('manifest.json отсутствует')
  } else {
    // Диспетч по формату: зашифрованный образ валидируется отдельно (непрозрачен). Ловим только
    // JSON-parse (не оборачиваем validateImageDir — иначе его throw ушёл бы в портативную ветку).
    let peeked = null
    try {
      peeked = readJson(manifestPath)
    } catch {
      // не JSON — упадёт ниже с внятной ошибкой ManifestSchema
    }
    if (peeked?.format === 'nitinol-vault-image') return validateImageDir(dir, peeked)
    try {
      const parsed = ManifestSchema.safeParse(readJson(manifestPath))
      if (!parsed.success) {
        errors.push(
          `manifest.json невалиден: ${parsed.error.issues
            .map((i) => `${i.path.join('.')} ${i.message}`)
            .join('; ')}`,
        )
      } else {
        manifest = parsed.data
        if (!SUPPORTED_VERSIONS.includes(manifest.version)) {
          errors.push(
            `версия формата ${manifest.version} не поддерживается (известны: ${SUPPORTED_VERSIONS.join(', ')})`,
          )
        }
      }
    } catch (e) {
      errors.push(`manifest.json не читается: ${e.message}`)
    }
  }

  const projectDirs = []
  for (const top of ['projects', '_archive']) {
    const base = join(dir, top)
    if (!existsSync(base)) continue
    for (const id of readdirSync(base)) projectDirs.push(join(base, id))
  }
  if (!projectDirs.length) {
    errors.push('нет ни одного каталога проекта (projects/* или _archive/*)')
  }

  for (const pdir of projectDirs) {
    const pjson = join(pdir, 'project.json')
    if (!existsSync(pjson)) {
      errors.push(`${pjson}: project.json отсутствует`)
      continue
    }
    try {
      const parsed = ProjectSchema.safeParse(readJson(pjson))
      if (!parsed.success) errors.push(`${pjson}: ${parsed.error.issues[0].message}`)
      else projects++
    } catch (e) {
      errors.push(`${pjson}: не JSON (${e.message})`)
    }

    const ijson = join(pdir, 'items.json')
    if (existsSync(ijson)) {
      try {
        const file = ItemsFileSchema.parse(readJson(ijson))
        for (const raw of file.items) {
          const parsed = ItemSchema.safeParse(raw)
          if (!parsed.success) {
            errors.push(`${ijson}: айтем невалиден (${parsed.error.issues[0].path.join('.')})`)
          } else {
            items++
          }
        }
      } catch (e) {
        errors.push(`${ijson}: не JSON/структура (${e.message})`)
      }
    }
  }

  // Сверка контрольных счётчиков манифеста с фактически найденным.
  if (manifest) {
    if (manifest.counts.projects !== projects) {
      errors.push(`манифест обещал проектов ${manifest.counts.projects}, найдено ${projects}`)
    }
    if (manifest.counts.items !== items) {
      errors.push(`манифест обещал айтемов ${manifest.counts.items}, найдено ${items}`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    summary: { projects, items, version: manifest?.version ?? null },
  }
}

// Распаковка через yauzl.fromRandomAccessReader без fd-slicer.

class VaultFdReader extends yauzl.RandomAccessReader {
  /** @param {number} fd */
  constructor(fd) {
    super()
    this.fd = fd
    this.inFlight = 0
    this.closeRequested = false
    this.closing = false
    this.closed = false
    /** @type {Error | null} */
    this.closeErr = null
    /** @type {Array<(err: Error | null) => void>} */
    this.closeWaiters = []
  }

  /**
   * @param {Buffer} buf
   * @param {number} offset
   * @param {number} length
   * @param {number} position
   * @param {(err: Error | null, bytesRead: number) => void} cb
   */
  readChunk(buf, offset, length, position, cb) {
    if (this.closed || this.closing) {
      setImmediate(() => cb(new Error('Дескриптор архива уже закрыт.'), 0))
      return
    }
    this.inFlight += 1
    fsRead(this.fd, buf, offset, length, position, (err, bytesRead) => {
      this.inFlight -= 1
      cb(err, bytesRead)
      this.flushCloseIfIdle()
    })
  }

  /**
   * @param {Buffer} buffer
   * @param {number} offset
   * @param {number} length
   * @param {number} position
   * @param {(err: Error | null, bytesRead?: number) => void} callback
   */
  read(buffer, offset, length, position, callback) {
    if (length === 0) {
      setImmediate(() => callback(null, 0))
      return
    }
    let done = 0
    const step = () => {
      this.readChunk(buffer, offset + done, length - done, position + done, (err, bytesRead) => {
        if (err) return callback(err)
        done += bytesRead
        if (bytesRead === 0 || done >= length) return callback(null, done)
        step()
      })
    }
    step()
  }

  /**
   * @param {number} start
   * @param {number} end
   */
  _readStreamForRange(start, end) {
    let pos = start
    let reading = false
    let eofPushed = false
    const stream = new Readable({
      highWaterMark: RANGE_CHUNK_BYTES,
      read: (size) => {
        if (reading || eofPushed || stream.destroyed) return
        const toRead = Math.min(size, end - pos)
        if (toRead <= 0) {
          eofPushed = true
          stream.push(null)
          return
        }
        if (this.closeRequested || this.closed) {
          stream.destroy(new Error('Архив закрыт до завершения чтения записи.'))
          return
        }
        reading = true
        const buf = Buffer.allocUnsafe(toRead)
        this.readChunk(buf, 0, toRead, pos, (err, bytesRead) => {
          reading = false
          if (stream.destroyed) return
          if (err) {
            stream.destroy(err)
            return
          }
          if (bytesRead === 0) {
            stream.destroy(new Error('Неожиданный конец файла архива при чтении записи.'))
            return
          }
          pos += bytesRead
          const chunk = buf.subarray(0, bytesRead)
          if (pos >= end) {
            eofPushed = true
            stream.push(chunk)
            if (!stream.destroyed) stream.push(null)
            return
          }
          stream.push(chunk)
        })
      },
    })
    return stream
  }

  /** @param {(err: Error | null) => void} callback */
  close(callback) {
    if (this.closed) {
      setImmediate(() => callback(this.closeErr))
      return
    }
    this.closeWaiters.push(callback)
    this.closeRequested = true
    this.flushCloseIfIdle()
  }

  /** @returns {Promise<void>} */
  forceClose() {
    return new Promise((res) => {
      this.close(() => res())
    })
  }

  flushCloseIfIdle() {
    if (!this.closeRequested || this.inFlight > 0 || this.closing || this.closed) return
    this.closing = true
    fsClose(this.fd, (err) => {
      this.closing = false
      this.closed = true
      this.closeErr = err ?? null
      const waiters = this.closeWaiters.splice(0)
      for (const w of waiters) w(this.closeErr)
    })
  }
}

/**
 * @param {string} root
 * @param {string} target
 */
function isOutsideRoot(root, target) {
  const rel = relative(root, target)
  return rel !== '' && (isAbsolute(rel) || rel.split(sep)[0] === '..')
}

const RESERVED_WIN32_DEVICE_STEM_RE =
  /^(con|prn|aux|nul|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i

/** @param {string} segment */
function isWin32ReservedDeviceSegment(segment) {
  const stem = (segment.split('.')[0] ?? '').replace(/[. ]+$/, '')
  return RESERVED_WIN32_DEVICE_STEM_RE.test(stem)
}

/**
 * @param {import('yauzl').Entry} entry
 * @param {string} root
 * @param {NodeJS.Platform} [platform]
 */
function assertVaultZipEntrySafe(entry, root, platform = process.platform) {
  const name = entry.fileName
  const mode = (entry.externalFileAttributes >>> 16) & 0xffff
  if ((mode & IFMT) === IFLNK) {
    throw new Error(`Архив отвергнут: запись «${name}» — символьная ссылка.`)
  }
  const segments = name.split(/[\\/]+/)
  const traversal = segments.some((s) => s !== '' && s.replace(/[. ]+$/, '') === '')
  const win32Unsafe =
    platform === 'win32' &&
    (name.includes(':') || segments.some((s) => s !== '' && isWin32ReservedDeviceSegment(s)))
  if (
    name === '' ||
    name.includes('\0') ||
    name.startsWith('/') ||
    name.startsWith('\\') ||
    isAbsolute(name) ||
    /^[a-zA-Z]:/.test(name) ||
    traversal ||
    win32Unsafe
  ) {
    throw new Error(`Архив отвергнут: запись «${name}» с недопустимым путём.`)
  }
  const abs = resolve(root, name)
  if (isOutsideRoot(root, abs)) {
    throw new Error(`Архив отвергнут: запись «${name}» выходит за пределы каталога распаковки.`)
  }
}

/**
 * @param {string} zipPath
 * @param {string} dir
 */
export async function extractVaultZipSafely(zipPath, dir) {
  const root = await realpath(dir)
  /** @type {{ zip: import('yauzl').ZipFile, close: () => Promise<void> }} */
  const opened = await new Promise((resolveOpen, rejectOpen) => {
    fsOpen(zipPath, 'r', (openErr, fd) => {
      if (openErr) return rejectOpen(openErr)
      fsFstat(fd, (statErr, stats) => {
        if (statErr) return fsClose(fd, () => rejectOpen(statErr))
        const reader = new VaultFdReader(fd)
        yauzl.fromRandomAccessReader(
          reader,
          stats.size,
          {
            autoClose: true,
            lazyEntries: true,
            decodeStrings: true,
            validateEntrySizes: true,
            strictFileNames: false,
          },
          (zipErr, zipfile) => {
            if (zipErr || !zipfile) {
              void reader
                .forceClose()
                .then(() => rejectOpen(zipErr ?? new Error('ZIP не открывается')))
              return
            }
            resolveOpen({
              zip: zipfile,
              close: async () => {
                zipfile.close()
                await reader.forceClose()
              },
            })
          },
        )
      })
    })
  })

  /** @type {Readable | null} */
  let activeReadStream = null
  try {
    await new Promise((resolveDone, rejectDone) => {
      let settled = false
      /** @param {unknown} err */
      const fail = (err) => {
        if (settled) return
        settled = true
        opened.zip.close()
        rejectDone(err)
      }

      /** @param {import('yauzl').Entry} entry */
      const extractOne = async (entry) => {
        assertVaultZipEntrySafe(entry, root)
        if (entry.fileName.startsWith('__MACOSX/')) return

        const rawMode = (entry.externalFileAttributes >>> 16) & 0xffff
        const isDir =
          (rawMode & IFMT) === IFDIR ||
          entry.fileName.endsWith('/') ||
          (entry.versionMadeBy >>> 8 === 0 &&
            rawMode === 0 &&
            (entry.externalFileAttributes & 0x10) !== 0)
        const procMode = rawMode & 0o777 || (isDir ? 0o755 : 0o644)
        const dest = resolve(root, entry.fileName)
        if (isOutsideRoot(root, dest)) {
          throw new Error(
            `Архив отвергнут: запись «${entry.fileName}» выходит за пределы каталога распаковки.`,
          )
        }
        if (isDir) {
          await mkdir(dest, { recursive: true, mode: procMode })
          const canonicalDir = await realpath(dest)
          if (isOutsideRoot(root, canonicalDir)) {
            throw new Error(
              `Архив отвергнут: каталог «${entry.fileName}» выходит за пределы каталога распаковки.`,
            )
          }
          return
        }
        const destDir = dirname(dest)
        await mkdir(destDir, { recursive: true })
        const canonicalDestDir = await realpath(destDir)
        if (isOutsideRoot(root, canonicalDestDir)) {
          throw new Error(
            `Архив отвергнут: родительский каталог «${entry.fileName}» выходит за пределы каталога распаковки.`,
          )
        }
        /** @type {Readable} */
        const readStream = await new Promise((res, rej) => {
          opened.zip.openReadStream(entry, (err, s) => {
            if (err || !s) {
              rej(err ?? new Error('Поток записи не открывается'))
              return
            }
            const yauzlDestroy = s.destroy.bind(s)
            let cleaned = false
            s.destroy = function (error) {
              if (!cleaned) {
                cleaned = true
                yauzlDestroy()
              }
              return /** @type {Readable} */ (Readable.prototype.destroy.call(this, error))
            }
            res(s)
          })
        })
        activeReadStream = readStream
        const out = createWriteStream(dest, { mode: procMode })
        /** @type {Promise<void>} */
        const outClosed = new Promise((res) => {
          if (out.closed) res()
          else out.once('close', () => res())
        })
        try {
          await pipeline(readStream, out)
        } finally {
          activeReadStream = null
          await outClosed
        }
      }

      opened.zip.on('error', fail)
      opened.zip.on('end', () => {
        if (settled) return
        settled = true
        resolveDone(undefined)
      })
      opened.zip.on('entry', (entry) => {
        if (settled) return
        void extractOne(entry)
          .then(() => {
            if (!settled) opened.zip.readEntry()
          })
          .catch(fail)
      })
      opened.zip.readEntry()
    })
  } finally {
    activeReadStream?.destroy()
    await opened.close()
  }
}

/** Распаковывает ZIP во временный каталог и валидирует его. */
export async function validateVaultZip(zipPath) {
  const dir = mkdtempSync(join(tmpdir(), 'nitinol-vault-validate-'))
  try {
    await extractVaultZipSafely(zipPath, dir)
    return validateVaultDir(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  const target = process.argv[2]
  if (!target) {
    console.error('Usage: node scripts/validate-vault.mjs <vault.zip | extracted-dir>')
    process.exit(2)
  }
  const result = target.toLowerCase().endsWith('.zip')
    ? await validateVaultZip(target)
    : validateVaultDir(target)

  if (result.ok) {
    console.log(
      result.summary.kind === 'image'
        ? `vault-image OK — v${result.summary.version}, ${result.summary.encrypted ? 'зашифрован' : 'плейнтекст'}`
        : `vault OK — формат v${result.summary.version}, проектов ${result.summary.projects}, айтемов ${result.summary.items}`,
    )
    process.exit(0)
  }
  console.error('vault НЕ валиден:')
  for (const e of result.errors) console.error(`  - ${e}`)
  process.exit(1)
}

// Проверка имени исключает запуск CLI при встраивании в сборку другого приложения.
const cliEntry = process.argv[1]
if (
  cliEntry &&
  cliEntry.endsWith('validate-vault.mjs') &&
  fileURLToPath(import.meta.url) === cliEntry
) {
  main().catch((e) => {
    console.error(e)
    process.exit(1)
  })
}
