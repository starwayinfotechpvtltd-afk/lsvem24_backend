//express
const express = require("express");
const route = express.Router();

//admin index.js
const admin = require("./admin/index");

//client index.js
const client = require("./client/index");

//subscriptions & webhooks
const subscriptions = require("./client/subscription.route");
const webhooks = require("./client/webhook.route");

route.use("/admin", admin);
route.use("/client", client);
route.use("/subscriptions", subscriptions);
route.use("/webhooks", webhooks);

module.exports = route;
