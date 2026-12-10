const setName = "nekoverse-integration-rs";
const member = "mongo-integration:27017";
const hello = db.adminCommand({ hello: 1 });

if (!hello.setName) {
  db.adminCommand({
    replSetInitiate: {
      _id: setName,
      members: [{ _id: 0, host: member }],
      writeConcernMajorityJournalDefault: true,
    },
  });
  quit(1);
}

if (!hello.isWritablePrimary || hello.setName !== setName || hello.me !== member) quit(1);

// The suite checks this marker before creating or dropping any collection.
const marker = { _id: "nekoverse-mongodb-integration", purpose: "isolated-mongodb-integration" };
const environment = db.getSiblingDB("nekoverse_integration").getCollection("environment");
const existing = environment.findOne({ _id: marker._id });
if (existing && existing.purpose !== marker.purpose) quit(1);
if (!existing) environment.insertOne(marker, { writeConcern: { w: "majority", j: true } });
