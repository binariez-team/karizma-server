require("dotenv").config();
const cron = require("node-cron");
const path = require("path");
const fs = require("fs");
const { google } = require("googleapis");
const moment = require("moment-timezone");
const db = require("./config/database");
const { TZ, nowMoment } = require("./utils/beirutTime");

// Prepare exports directory
const exportsFolder = path.join(__dirname, "exports");
if (!fs.existsSync(exportsFolder)) fs.mkdirSync(exportsFolder);

// Google Drive Auth - OAuth2 Refresh Token
const oAuth2Client = new google.auth.OAuth2(
    process.env.OAUTH_CLIENT_ID,
    process.env.OAUTH_CLIENT_SECRET,
);
oAuth2Client.setCredentials({ refresh_token: process.env.OAUTH_REFRESH_TOKEN });

const drive = google.drive({ version: "v3", auth: oAuth2Client });

// Generate file timestamp - YYYY_MM_DD_HH_MM_SS, Beirut wall clock
const NAME_FORMAT = "YYYY_MM_DD_HH_mm_ss";
function timestamp() {
    return nowMoment().format(NAME_FORMAT);
}

// ☁ Upload to Google Drive
async function uploadToDrive(filePath, fileName) {
    try {
        const res = await drive.files.create({
            resource: {
                name: fileName,
                parents: [process.env.DRIVE_FOLDER_ID],
            },
            media: { body: fs.createReadStream(filePath) },
            fields: "id, createdTime",
        });
        console.log(`☁️ Uploaded CSV to Drive: ${fileName}`);
        return res.data.id;
    } catch (error) {
        console.error("❌ Drive Upload Error:", error.message);
    }
}

// Helper to escape CSV values
function escapeCSV(val) {
    if (val === null || val === undefined) return "";
    const str = String(val);
    if (str.includes(",") || str.includes('\"') || str.includes("\n")) {
        return `"${str.replace(/"/g, '""')}"`;
    }
    return str;
}

// Parse the timestamp embedded in the export filename, as Beirut wall clock in the zone's
// own offset (+02:00 in winter, +03:00 in summer; date audit D-28)
// Filename pattern: customers_balances_YYYY_MM_DD_HH_MM_SS.csv
function parseExportDateFromName(file) {
    const m = file.match(/customers_balances_(\d{4}_\d{2}_\d{2}_\d{2}_\d{2}_\d{2})\.csv$/);
    if (!m) return null;
    const when = moment.tz(m[1], NAME_FORMAT, true, TZ);
    return when.isValid() ? when.toDate() : null;
}

// 🧹 Cleanup local exports older than 1 day
function cleanupLocalExports() {
    const cutoff = Date.now() - 1 * 24 * 60 * 60 * 1000;

    for (const file of fs.readdirSync(exportsFolder)) {
        const filePath = path.join(exportsFolder, file);

        let stats;
        try {
            stats = fs.statSync(filePath);
        } catch (e) {
            console.error(`stat failed for ${file}:`, e.message);
            continue;
        }
        if (!stats.isFile()) continue;

        const fromName = parseExportDateFromName(file);
        const fileTime = fromName ? fromName.getTime() : stats.mtimeMs;

        if (fileTime < cutoff) {
            try {
                fs.unlinkSync(filePath);
                console.log(`🗑 Removed old local export: ${file}`);
            } catch (e) {
                console.error(`Failed to delete ${file}:`, e.message);
            }
        }
    }
}

// 🧹 Cleanup Drive exports (keep only last 10)
async function cleanupDriveExports() {
    try {
        const files = [];
        let pageToken;

        do {
            const list = await drive.files.list({
                q: `'${process.env.DRIVE_FOLDER_ID}' in parents and trashed = false and name contains 'customers_balances_'`,
                fields: "nextPageToken, files(id, name, createdTime)",
                pageSize: 1000,
                pageToken,
            });
            if (list.data.files) files.push(...list.data.files);
            pageToken = list.data.nextPageToken;
        } while (pageToken);

        // Sort by createdTime descending (newest first)
        files.sort((a, b) => new Date(b.createdTime) - new Date(a.createdTime));

        if (files.length > 10) {
            const filesToDelete = files.slice(10); // Keep first 10
            for (const f of filesToDelete) {
                await drive.files.delete({ fileId: f.id });
                console.log(`☁️🗑 Removed old Drive export: ${f.name}`);
            }
        }
    } catch (err) {
        console.error("❌ Drive Cleanup Error:", err.message);
    }
}

async function exportCustomersBalances() {
    const time = timestamp();
    const fileName = `customers_balances_${time}.csv`;
    const filePath = path.join(exportsFolder, fileName);

    console.log(`📊 Export started: ${time}`);

    try {
        const query = `
            SELECT a.account_id, a.name, a.phone, ud.database_name, COALESCE(SUM(ji.debit) - SUM(ji.credit), 0) AS balance
            FROM journal_items ji
            LEFT JOIN journal_vouchers jv ON jv.journal_id = ji.journal_id_fk
            LEFT JOIN user_database ud ON ji.database_id = ud.database_id
            INNER JOIN accounts a ON ji.partner_id_fk = a.account_id
            WHERE ji.is_deleted = 0
            AND a.is_customer = 1
            AND a.is_deleted = 0
            GROUP BY a.account_id, a.name, a.phone, ud.database_name
            HAVING balance != 0
            ORDER BY balance DESC;
        `;

        const [rows] = await db.query(query);

        // Build CSV
        let csvContent = "account_id,name,phone,database_name,balance\n";

        for (const row of rows) {
            const rowData = [
                escapeCSV(row.account_id),
                escapeCSV(row.name),
                escapeCSV(row.phone),
                escapeCSV(row.database_name),
                escapeCSV(row.balance),
            ];
            csvContent += rowData.join(",") + "\n";
        }

        fs.writeFileSync(filePath, csvContent, "utf8");
        console.log(`✔ CSV saved locally: ${fileName}`);

        await uploadToDrive(filePath, fileName);

        await cleanupDriveExports();

        cleanupLocalExports();

        // Clean up locally after upload
        if (fs.existsSync(filePath)) {
            fs.unlinkSync(filePath);
            console.log(`🗑 Removed local CSV: ${fileName}`);
        }
    } catch (err) {
        console.error("❌ Export failed:", err.message);
    }
}

function initExportCron() {
    console.log("🔁 Initializing export customers balances cron...");

    // Run once at startup
    exportCustomersBalances();

    // Schedule → every 1 hour (runs at minute 0 past every hour)
    cron.schedule("0 * * * *", exportCustomersBalances, {
        timezone: "Asia/Beirut",
    });

    console.log("🕒 Scheduled export job active ✔");
}

module.exports = initExportCron;
