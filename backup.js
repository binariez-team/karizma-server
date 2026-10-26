require('dotenv').config();
const cron = require('node-cron');
const mysqldump = require('mysqldump');
const path = require('path');
const fs = require('fs');
const zlib = require('zlib');
const { pipeline } = require('stream/promises');
const { google } = require('googleapis');
const moment = require('moment-timezone');
const { TZ, nowMoment } = require('./utils/beirutTime');

const parsedRetention = parseInt(process.env.BACKUP_RETENTION_DAYS, 10);
const BACKUP_RETENTION_DAYS = Number.isFinite(parsedRetention) ? parsedRetention : 3;
const BACKUP_NAME = process.env.BACKUP_NAME || 'backup';

// Prepare backup directory
const backupsFolder = path.join(__dirname, 'backups');
if (!fs.existsSync(backupsFolder)) fs.mkdirSync(backupsFolder);

// Google Drive Auth - OAuth2 Refresh Token
const oAuth2Client = new google.auth.OAuth2(
    process.env.OAUTH_CLIENT_ID,
    process.env.OAUTH_CLIENT_SECRET
);
oAuth2Client.setCredentials({ refresh_token: process.env.OAUTH_REFRESH_TOKEN });

const drive = google.drive({ version: 'v3', auth: oAuth2Client });

// 🕒 Generate Beirut timestamp (AM/PM, safe for filename)
// function timestamp() {
//     return new Date()
//         .toLocaleString('en-US', { timeZone: 'Asia/Beirut', hour12: true })
//         .replace(/\//g, '-') 
//         .replace(/:/g, '-')
//         .replace(/,/g, '')
//         .replace(/ /g, '_');
// }

// File timestamp, Beirut wall clock: YYYY-MM-DD_HH-mm-ss (date audit D-28). Zero-padded
// so names sort by time, and no space or colon, so a copy to a Windows or FAT drive
// keeps the name.
const NAME_FORMAT = 'YYYY-MM-DD_HH-mm-ss';
function timestamp() {
    return nowMoment().format(NAME_FORMAT);
}

// ☁ Upload to Google Drive
async function uploadToDrive(filePath, fileName) {
    try {
        const res = await drive.files.create({
            resource: {
                name: fileName,
                parents: [process.env.DRIVE_FOLDER_ID]
            },
            media: { body: fs.createReadStream(filePath) },
            fields: 'id, createdTime'
        });
        console.log(`☁️ Uploaded to Drive: ${fileName}`);
        return res.data.id;
    } catch (error) {
        console.error("❌ Drive Upload Error:", error.message);
    }
}

// Parse the timestamp embedded in the backup filename, as Beirut wall clock in the zone's
// own offset (+02:00 in winter, +03:00 in summer; a fixed +03:00 aged winter files an
// hour early). Filename patterns: <BACKUP_NAME>_YYYY-MM-DD_HH-mm-ss.sql.gz, and the older
// <BACKUP_NAME>_YYYY-MM-DD H:mm:ss.sql.gz (hour not padded) still on disk.
function parseBackupDateFromName(file) {
    const m =
        file.match(/_(\d{4}-\d{2}-\d{2})_(\d{2})-(\d{2})-(\d{2})\.sql\.gz$/) ||
        file.match(/_(\d{4}-\d{2}-\d{2}) (\d{1,2}):(\d{2}):(\d{2})\.sql\.gz$/);
    if (!m) return null;
    const hh = String(m[2]).padStart(2, '0');
    const when = moment.tz(`${m[1]} ${hh}:${m[3]}:${m[4]}`, 'YYYY-MM-DD HH:mm:ss', true, TZ);
    return when.isValid() ? when.toDate() : null;
}

// 🧹 Cleanup Local Backups
function cleanupLocalBackups() {
    const cutoff = Date.now() - BACKUP_RETENTION_DAYS * 24 * 60 * 60 * 1000;

    for (const file of fs.readdirSync(backupsFolder)) {
        const filePath = path.join(backupsFolder, file);

        let stats;
        try {
            stats = fs.statSync(filePath);
        } catch (e) {
            console.error(`stat failed for ${file}:`, e.message);
            continue;
        }
        if (!stats.isFile()) continue;

        const fromName = parseBackupDateFromName(file);
        const fileTime = fromName ? fromName.getTime() : stats.mtimeMs;

        if (fileTime < cutoff) {
            try {
                fs.unlinkSync(filePath);
                console.log(`🗑 Removed local old backup: ${file}`);
            } catch (e) {
                console.error(`Failed to delete ${file}:`, e.message);
            }
        }
    }
}

// 🧹 Cleanup Drive backups older than X days
async function cleanupDriveBackups() {
    const cutoffDate = new Date(Date.now() - BACKUP_RETENTION_DAYS * 864e5).toISOString();
    let pageToken;

    try {
        do {
            const list = await drive.files.list({
                q: `'${process.env.DRIVE_FOLDER_ID}' in parents and trashed = false and name contains '${BACKUP_NAME}'`,
                fields: 'nextPageToken, files(id, name, createdTime)',
                pageSize: 1000,
                pageToken
            });

            for (const f of list.data.files || []) {
                if (f.createdTime < cutoffDate) {
                    await drive.files.delete({ fileId: f.id });
                    console.log(`☁️🗑 Removed Drive backup: ${f.name}`);
                }
            }

            pageToken = list.data.nextPageToken;
        } while (pageToken);
    } catch (err) {
        console.error("❌ Drive Cleanup Error:", err.message);
    }
}

// 📦 Backup DB → Compress → Upload → Cleanup
async function backupDatabase() {
    const time = timestamp();
    const sqlFile = `${BACKUP_NAME}_${time}.sql`;
    const sqlPath = path.join(backupsFolder, sqlFile);
    const gzFile = `${sqlFile}.gz`;
    const gzPath = `${sqlPath}.gz`;

    console.log(`📀 Backup started: ${time}`);

    try {
        await mysqldump({
            connection: {
                host: process.env.DB_HOST,
                user: process.env.DB_USER,
                password: process.env.DB_PASS,
                database: process.env.DB_NAME,
            },
            dumpToFile: sqlPath
        });

        console.log(`✔ SQL saved locally`);

        await pipeline(
            fs.createReadStream(sqlPath),
            zlib.createGzip(),
            fs.createWriteStream(gzPath)
        );
        console.log(`🗜 Created compressed backup`);

        fs.unlinkSync(sqlPath);

        await uploadToDrive(gzPath, gzFile);

        cleanupLocalBackups();
        await cleanupDriveBackups();

    } catch (err) {
        console.error("❌ Backup failed:", err.message);
    }
}

// 🎯 Cron init
function initBackupCron() {
    console.log("🔁 Initializing backup cron...");

    // Run once at startup
    backupDatabase();

    // Schedule → 12AM, 12PM, 3PM, 6PM Beirut
    cron.schedule('0 0,12,15,18 * * *', backupDatabase, {
        timezone: "Asia/Beirut"
    });

    console.log("🕒 Scheduled jobs active ✔");
}

module.exports = initBackupCron;
