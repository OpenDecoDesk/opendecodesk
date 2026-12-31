# Image cleanup on the website

**Settings → Orphaned images** shows how many writes the cleanup tool can still use today. If the tool pauses, use **Resume image scan** in the same tab after midnight UTC. It keeps the last saved step. Reloading during the storage listing may require a new scan. After a day of inactivity another scan can retire the checkpoint.

The default daily allowance is 40,000 database writes per installation across all administrators. The operator can set the website variable `IMAGE_CLEANUP_DAILY_WRITES` to a positive integer up to 60,000. A very small allowance may prevent a single step from fitting. Desktop uses its own local database.

Each step reserves an upper bound before writing. Interrupted attempts can leave part of that reservation unused. The counter covers cleanup operations only. Other traffic and installations may use additional writes from the same Cloudflare account. Check account usage before a large cleanup.

The app lists only uploads at least a day old. Download a copy before removal. The server requires a completed reference check started within the last ten minutes and refuses deletion when its write reservation cannot be made. If the check expires, run it again. Avoid concurrent image edits during removal.
