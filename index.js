//express
require("dotenv").config()
const express = require("express");
const app = express();

//cors
const cors = require("cors");

app.use(cors());

//logging middleware
var logger = require("morgan");
app.use(logger("dev"));
app.use(
  express.json({
    limit: "5000mb",
    verify: (req, res, buf) => {
      if (
        req.originalUrl &&
        (req.originalUrl.includes("/webhooks/razorpay") ||
          req.originalUrl.includes("/razorpay/webhook"))
      ) {
        req.rawBody = buf;
      }
    },
  })
);
app.use(express.urlencoded({ extended: true, limit: "5000mb" }));

//path
const path = require("path");


//node-cron
const cron = require("node-cron");

//moment
const moment = require("moment");

//connection.js
const db = require("./util/connection");

//fs
const fs = require("fs");

//socket io
const http = require("http");
const server = http.createServer(app);
global.io = require("socket.io")(server);

//import model
const Setting = require("./models/setting.model");

//settingJson
const settingJson = require("./setting");

//Declare global variable
global.settingJSON = {};

async function initializeSettings() {
  try {
    const setting = await Setting.findOne().sort({ createdAt: -1 });
    if (setting) {
      console.log("In setting initialize Settings");
      global.settingJSON = setting;
    } else {
      global.settingJSON = settingJson;
    }
  } catch (error) {
    console.error("Failed to initialize settings:", error);
    global.settingJSON = settingJson;
  }
}

//Declare the function as a global variable to update the setting.js file
global.updateSettingFile = (settingData) => {
  const settingJSON = JSON.stringify(settingData, null, 2);
  fs.writeFileSync("setting.js", `module.exports = ${settingJSON};`, "utf8");

  global.settingJSON = settingData; // Update global variable
  console.log("Settings file updated.");
};

db.on("error", console.error.bind(console, "Connection Error: "));
db.once("open", async () => {
  console.log("Mongo: successfully connected to db");

  try {
    await initializeSettings();
    console.log("Settings initialized on startup");
    const seedPremiumPlans = require("./util/seedPremiumPlans");
    await seedPremiumPlans();
    const seedDailyRewards = require("./util/seedDailyRewards");
    await seedDailyRewards();
  } catch (e) {
    console.error("initializeSettings failed on startup:", e);
  }

  require("./socket");

  const routes = require("./routes/index");
  
  app.use('/api', routes);

  app.use(
    "/uploads",
    express.static(path.join(__dirname, "uploads"), {
      setHeaders: (res, filePath) => {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Access-Control-Allow-Headers", "*");
        res.setHeader("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
        res.setHeader("Accept-Ranges", "bytes");
        if (filePath.endsWith(".m3u8")) {
          res.setHeader("Content-Type", "application/vnd.apple.mpegurl");
          res.setHeader("Cache-Control", "no-cache");
        } else if (filePath.endsWith(".ts")) {
          res.setHeader("Content-Type", "video/MP2T");
          res.setHeader("Cache-Control", "public, max-age=31536000");
        }
      },
    })
  );

  app.use(express.static(path.join(__dirname, "public")));
  
  // ✅ FIX: This catch-all route should be LAST and should NOT catch API routes
  app.get("/*", (req, res) => {
    // Check if it's an API route
    if (req.path.startsWith('/api')) {
      return res.status(404).json({ status: false, message: 'API route not found' });
    }
    res.status(200).sendFile(path.join(__dirname, "public", "index.html"));
  });

  const PORT = process.env.PORT || 5000;
  server.listen(PORT, '0.0.0.0', () => {
    console.log("Hello World ! listening on " + PORT);
  });

  // Configure timeouts on HTTP server to support uploads of any file size
  server.timeout = 0; // Disable socket timeout (unlimited)
  server.keepAliveTimeout = 3600000; // 1 hour keep-alive
  server.headersTimeout = 3601000; // Must be greater than keepAliveTimeout
  if (typeof server.requestTimeout !== 'undefined') {
    server.requestTimeout = 0; // Disable request timeout in Node 18+
  }
});



//import model
const Video = require("./models/video.model");
const User = require("./models/user.model");
const UserWiseSubscription = require("./models/userWiseSubscription.model");

//Schedule a task to run every 10 minutes for update scheduleType from 1 to 2
cron.schedule("*/10 * * * *", async () => {
  console.log("this function will run every 10 minutes...");

  const currentTime = moment().toISOString(); //get the current date and time
  console.log("currentTime: ", currentTime);

  await Video.updateMany(
    {
      scheduleType: 1,
      scheduleTime: { $lt: currentTime }, //less than today's date and time
    },
    { $set: { scheduleType: 2 } }
  );
});

//Schedule a task to update user's daily watch Ads
cron.schedule("0 0 * * *", async () => {
  await User.updateMany(
    {
      "watchAds.count": { $gt: 0 },
      "watchAds.date": { $ne: null },
    },
    {
      $set: {
        "watchAds.count": 0,
        "watchAds.date": null,
      },
    }
  );
});

//Schedule a task automatically unsubscribed from channel (less than 30 days)
cron.schedule("0 0 * * *", async () => {
  try {
    const oneMonthAgo = new Date();
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);

    // Find subscriptions older than 30 days
    const expiredSubscriptions = await UserWiseSubscription.find({ createdAt: { $lt: oneMonthAgo }, isPublic: false });

    // Unsubscribe all users with expired subscriptions
    for (const subscription of expiredSubscriptions) {
      await UserWiseSubscription.deleteOne({ _id: subscription._id });
      console.log(`User ${subscription.userId} automatically unsubscribed from channel ${subscription.channelId}`);
    }
  } catch (error) {
    console.error("Error in the cron job:", error);
  }
});

// Schedule subscription maintenance every 30 minutes (trial ending soon reminders & expiration sync)
const { runSubscriptionMaintenanceCron } = require("./util/premiumAccess");
const { notifyTrialEndingSoon } = require("./util/subscriptionNotificationService");

cron.schedule("*/30 * * * *", async () => {
  try {
    await runSubscriptionMaintenanceCron({ notifyTrialEndingSoon });
  } catch (error) {
    console.error("Error in subscription maintenance cron:", error);
  }
});
