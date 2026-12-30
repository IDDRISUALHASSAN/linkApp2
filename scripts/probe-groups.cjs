// Probe which router actually answers /api/groups on the running server.
(async () => {
  const res = await fetch("http://localhost:3000/api/groups", {
    headers: { Authorization: "Bearer invalidtoken" },
  });
  console.log("status:", res.status, "body:", (await res.text()).slice(0, 200));
  const res2 = await fetch("http://localhost:3000/api/groups", {});
  console.log(
    "no-auth status:",
    res2.status,
    (await res2.text()).slice(0, 200),
  );
})();
