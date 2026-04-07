require("dotenv").config();
const express = require("express");
const axios = require("axios");
const https = require("https");
const path = require("path");
const crypto = require("crypto");

const app = express();

app.use(express.json());
app.use(express.static(path.join(__dirname, "public")));

function normalizeUrl(url) {
  return String(url || "").replace(/\/+$/, "");
}

function loadClusterConfigs() {
  if (process.env.PROXMOX_CLUSTERS) {
    let parsed;

    try {
      parsed = JSON.parse(process.env.PROXMOX_CLUSTERS);
    } catch (error) {
      throw new Error("PROXMOX_CLUSTERS harus valid JSON array");
    }

    if (!Array.isArray(parsed) || parsed.length === 0) {
      throw new Error("PROXMOX_CLUSTERS harus berisi minimal 1 cluster");
    }

    return parsed.map((cluster, index) => {
      const id = String(cluster.id || "").trim();
      const url = normalizeUrl(cluster.url);
      const tokenId = String(cluster.tokenId || "").trim();
      const tokenSecret = String(cluster.tokenSecret || "").trim();

      if (!id || !url || !tokenId || !tokenSecret) {
        throw new Error(`Cluster index ${index} belum lengkap: wajib id, url, tokenId, tokenSecret`);
      }

      return { id, url, tokenId, tokenSecret };
    });
  }

  if (process.env.PROXMOX_HOSTS) {
    const ids = process.env.PROXMOX_HOSTS.split(",")
      .map((id) => id.trim())
      .filter(Boolean);

    if (ids.length === 0) {
      throw new Error("PROXMOX_HOSTS tidak boleh kosong");
    }

    return ids.map((id) => {
      const prefix = id.replace(/[^a-zA-Z0-9]/g, "_").toUpperCase();
      const url = normalizeUrl(process.env[`PROXMOX_${prefix}_URL`]);
      const tokenId = String(process.env[`PROXMOX_${prefix}_TOKEN_ID`] || "").trim();
      const tokenSecret = String(process.env[`PROXMOX_${prefix}_TOKEN_SECRET`] || "").trim();

      if (!url || !tokenId || !tokenSecret) {
        throw new Error(
          `Cluster ${id} belum lengkap. Wajib PROXMOX_${prefix}_URL, PROXMOX_${prefix}_TOKEN_ID, PROXMOX_${prefix}_TOKEN_SECRET`,
        );
      }

      return {
        id,
        url,
        tokenId,
        tokenSecret,
      };
    });
  }

  if (process.env.PROXMOX_URL && process.env.PROXMOX_TOKEN_ID && process.env.PROXMOX_TOKEN_SECRET) {
    return [
      {
        id: process.env.PROXMOX_DEFAULT_CLUSTER || "default",
        url: normalizeUrl(process.env.PROXMOX_URL),
        tokenId: process.env.PROXMOX_TOKEN_ID,
        tokenSecret: process.env.PROXMOX_TOKEN_SECRET,
      },
    ];
  }

  throw new Error("Konfigurasi Proxmox tidak ditemukan. Isi PROXMOX_CLUSTERS atau PROXMOX_URL + token.");
}

function createApiClient(clusterConfig) {
  return axios.create({
    baseURL: `${clusterConfig.url}/api2/json`,
    headers: {
      Authorization: `PVEAPIToken=${clusterConfig.tokenId}=${clusterConfig.tokenSecret}`,
    },
    httpsAgent: new https.Agent({
      rejectUnauthorized: false,
    }),
  });
}

const proxmoxClusters = loadClusterConfigs().map((clusterConfig) => ({
  ...clusterConfig,
  api: createApiClient(clusterConfig),
}));

const clusterMap = new Map(proxmoxClusters.map((cluster) => [cluster.id, cluster]));

function resolveCluster(req, options = {}) {
  const { required = false } = options;
  const clusterId = req.params.cluster || req.query.cluster || req.body?.cluster;

  if (clusterId) {
    const cluster = clusterMap.get(clusterId);
    if (!cluster) {
      return { error: `Cluster ${clusterId} tidak ditemukan` };
    }

    return { cluster };
  }

  if (proxmoxClusters.length === 1) {
    return { cluster: proxmoxClusters[0] };
  }

  if (required) {
    return { error: "Parameter cluster wajib diisi" };
  }

  return { cluster: null };
}

async function fetchNodesFromCluster(cluster) {
  const response = await cluster.api.get("/nodes");

  return response.data.data.map((node) => ({
    ...node,
    cluster: cluster.id,
  }));
}

async function fetchVmsFromCluster(cluster) {
  const nodes = await fetchNodesFromCluster(cluster);

  const vmGroups = await Promise.all(
    nodes.map(async (node) => {
      const vmRes = await cluster.api.get(`/nodes/${node.node}/qemu`);

      return vmRes.data.data.map((vm) => ({
        cluster: cluster.id,
        node: node.node,
        vmid: vm.vmid,
        name: vm.name,
        status: vm.status,
        uptime: vm.uptime,
        cpu: vm.cpu,
        memory: vm.mem,
        maxMemory: vm.maxmem,
        cpuCores: vm.cpus,
      }));
    }),
  );

  return vmGroups.flat();
}

function parseError(err) {
  return err.response?.data || err.message;
}

class ValidationError extends Error {}

const generatedVmCredentials = new Map();
const DEFAULT_SSH_PORT = parseIntegerField(process.env.DEFAULT_VM_SSH_PORT || 22, "DEFAULT_VM_SSH_PORT", {
  min: 1,
  max: 65535,
});
const MAX_SSH_CREDENTIAL_CACHE = 1000;

function buildCredentialCacheKey(clusterId, node, vmid) {
  return `${clusterId}::${node}::${vmid}`;
}

function trimSshCredentialCacheIfNeeded() {
  if (generatedVmCredentials.size < MAX_SSH_CREDENTIAL_CACHE) {
    return;
  }

  const oldestKey = generatedVmCredentials.keys().next().value;
  if (oldestKey) {
    generatedVmCredentials.delete(oldestKey);
  }
}

function storeVmCredential(entry) {
  const key = buildCredentialCacheKey(entry.cluster, entry.node, entry.vmid);
  trimSshCredentialCacheIfNeeded();
  generatedVmCredentials.set(key, {
    ...entry,
    createdAt: new Date().toISOString(),
  });
}

function getStoredVmCredential(clusterId, node, vmid) {
  const key = buildCredentialCacheKey(clusterId, node, vmid);
  return generatedVmCredentials.get(key) || null;
}

function removeStoredVmCredential(clusterId, node, vmid) {
  const key = buildCredentialCacheKey(clusterId, node, vmid);
  generatedVmCredentials.delete(key);
}

function normalizeVmHostname(name, vmid) {
  const base = String(name || "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "");

  if (base) {
    return base.slice(0, 63);
  }

  return `vm-${vmid}`;
}

function generatePassword(length = 18) {
  const charset = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789!@#$%";
  let result = "";

  for (let i = 0; i < length; i += 1) {
    result += charset[crypto.randomInt(0, charset.length)];
  }

  return result;
}

function pickFirstIpv4FromGuestAgent(agentPayload) {
  const interfaces = Array.isArray(agentPayload)
    ? agentPayload
    : Array.isArray(agentPayload?.result)
      ? agentPayload.result
      : [];

  for (const iface of interfaces) {
    const addresses = Array.isArray(iface["ip-addresses"]) ? iface["ip-addresses"] : [];
    for (const address of addresses) {
      const type = String(address["ip-address-type"] || "").toLowerCase();
      const value = String(address["ip-address"] || "").trim();

      if (type !== "ipv4" || !value || value.startsWith("127.")) {
        continue;
      }

      return value;
    }
  }

  return null;
}

async function fetchVmGuestNetworkInterfaces(cluster, node, vmid) {
  const endpoint = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/agent/network-get-interfaces`;

  try {
    const response = await cluster.api.post(endpoint);
    return response.data?.data;
  } catch (firstError) {
    try {
      const response = await cluster.api.get(endpoint);
      return response.data?.data;
    } catch (secondError) {
      return null;
    }
  }
}

async function detectVmIpFromGuestAgent(cluster, node, vmid) {
  const interfaces = await fetchVmGuestNetworkInterfaces(cluster, node, vmid);
  if (!interfaces) {
    return {
      ip: null,
      source: "guest-agent-unavailable",
    };
  }

  const ip = pickFirstIpv4FromGuestAgent(interfaces);
  if (!ip) {
    return {
      ip: null,
      source: "guest-agent-no-ip",
    };
  }

  return {
    ip,
    source: "guest-agent",
  };
}

async function trySetGuestUserPassword(cluster, node, vmid, username, password) {
  const endpoint = `/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/agent/set-user-password`;
  const payload = new URLSearchParams();
  payload.append("username", username);
  payload.append("password", password);
  payload.append("crypted", "0");

  try {
    await cluster.api.post(endpoint, payload.toString(), {
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });

    return {
      applied: true,
      error: null,
    };
  } catch (error) {
    return {
      applied: false,
      error: parseError(error),
    };
  }
}

function flattenError(error) {
  if (!error) {
    return "-";
  }

  if (typeof error === "string") {
    return error;
  }

  if (error.message && typeof error.message === "string") {
    return error.message;
  }

  try {
    return JSON.stringify(error);
  } catch (stringifyError) {
    return String(error);
  }
}

async function fetchVmHostname(cluster, node, vmid, fallbackName = "") {
  try {
    const response = await cluster.api.get(`/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`);
    const vmName = String(response.data?.data?.name || fallbackName).trim();

    return normalizeVmHostname(vmName, vmid);
  } catch (error) {
    return normalizeVmHostname(fallbackName, vmid);
  }
}

function hasStorageContent(storage, contentType) {
  const contentList = String(storage?.content || "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);

  return contentList.includes(contentType);
}

function parseIntegerField(value, fieldName, options = {}) {
  const { min = 1, max = Number.MAX_SAFE_INTEGER } = options;
  const parsed = Number.parseInt(value, 10);

  if (!Number.isInteger(parsed)) {
    throw new ValidationError(`${fieldName} harus berupa angka bulat`);
  }

  if (parsed < min || parsed > max) {
    throw new ValidationError(`${fieldName} harus di antara ${min} sampai ${max}`);
  }

  return parsed;
}

function parseBooleanField(value, fieldName, defaultValue = false) {
  if (value === undefined || value === null || value === "") {
    return defaultValue;
  }

  if (typeof value === "boolean") {
    return value;
  }

  if (typeof value === "number") {
    return value !== 0;
  }

  const normalized = String(value).trim().toLowerCase();
  if (["1", "true", "yes", "y", "on"].includes(normalized)) {
    return true;
  }

  if (["0", "false", "no", "n", "off"].includes(normalized)) {
    return false;
  }

  throw new ValidationError(`${fieldName} harus bernilai true/false`);
}

async function fetchNodeStorages(cluster, node) {
  const response = await cluster.api.get(`/nodes/${encodeURIComponent(node)}/storage`);

  return response.data.data.map((storage) => ({
    storage: storage.storage,
    type: storage.type,
    shared: storage.shared,
    active: storage.active,
    enabled: storage.enabled,
    content: storage.content,
  }));
}

async function fetchNodeBridges(cluster, node) {
  const response = await cluster.api.get(`/nodes/${encodeURIComponent(node)}/network`);

  return response.data.data
    .filter((item) => String(item.type || "").toLowerCase() === "bridge")
    .map((bridge) => ({
      iface: bridge.iface,
      active: bridge.active,
      autostart: bridge.autostart,
      method: bridge.method,
    }));
}

async function fetchNodeIsos(cluster, node, storages) {
  const isoStorages = storages.filter((storage) => hasStorageContent(storage, "iso"));
  if (!isoStorages.length) {
    return [];
  }

  const isoGroups = await Promise.all(
    isoStorages.map(async (storage) => {
      try {
        const response = await cluster.api.get(
          `/nodes/${encodeURIComponent(node)}/storage/${encodeURIComponent(storage.storage)}/content`,
          {
            params: { content: "iso" },
          },
        );

        return response.data.data.map((item) => ({
          volid: item.volid,
          storage: storage.storage,
          name: (item.volid || item.content || "ISO").split("/").pop(),
          size: item.size,
        }));
      } catch (error) {
        return [];
      }
    }),
  );

  const uniqueMap = new Map();
  isoGroups
    .flat()
    .filter((iso) => iso.volid)
    .forEach((iso) => {
      if (!uniqueMap.has(iso.volid)) {
        uniqueMap.set(iso.volid, iso);
      }
    });

  return Array.from(uniqueMap.values()).sort((a, b) => a.name.localeCompare(b.name));
}

async function loadNodeCreateResources(cluster, node) {
  const [storages, bridges] = await Promise.all([
    fetchNodeStorages(cluster, node),
    fetchNodeBridges(cluster, node),
  ]);

  const vmStorages = storages.filter(
    (storage) =>
      hasStorageContent(storage, "images") &&
      Number(storage.enabled ?? 1) !== 0 &&
      Number(storage.active ?? 1) !== 0,
  );

  const bridgesActiveFirst = bridges
    .slice()
    .sort((a, b) => Number(b.active || 0) - Number(a.active || 0));

  const isos = await fetchNodeIsos(cluster, node, storages);

  return {
    storages: vmStorages,
    bridges: bridgesActiveFirst,
    isos,
  };
}

app.get("/create-vm", (req, res) => {
  res.sendFile(path.join(__dirname, "public", "create-vm.html"));
});

app.get("/clusters", (req, res) => {
  const data = proxmoxClusters.map((cluster) => ({
    id: cluster.id,
    url: cluster.url,
  }));

  res.json(data);
});

// 🔹 Endpoint: data resource untuk halaman create VM
app.get("/vm/create/resources", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req, { required: true });
    if (error) {
      return res.status(400).json({ error });
    }

    const selectedNode = String(req.query?.node || "").trim();
    const nodes = await fetchNodesFromCluster(cluster);

    const payload = {
      cluster: cluster.id,
      nodes: nodes.map((node) => ({
        node: node.node,
        status: node.status,
        type: node.type,
      })),
    };

    if (!selectedNode) {
      return res.json(payload);
    }

    const nodeExists = nodes.some((node) => node.node === selectedNode);
    if (!nodeExists) {
      return res.status(400).json({
        error: `Node ${selectedNode} tidak ditemukan di cluster ${cluster.id}`,
      });
    }

    const resources = await loadNodeCreateResources(cluster, selectedNode);
    return res.json({
      ...payload,
      selectedNode,
      ...resources,
    });
  } catch (err) {
    return res.status(500).json({
      error: parseError(err),
    });
  }
});

// 🔹 Endpoint: list semua node
app.get("/nodes", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req);
    if (error) {
      return res.status(400).json({ error });
    }

    const targets = cluster ? [cluster] : proxmoxClusters;
    const result = await Promise.all(targets.map(fetchNodesFromCluster));

    return res.json(result.flat());
  } catch (err) {
    return res.status(500).json({
      error: parseError(err),
    });
  }
});

// 🔹 Endpoint: list semua VM dari semua node
app.get("/vms", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req);
    if (error) {
      return res.status(400).json({ error });
    }

    const targets = cluster ? [cluster] : proxmoxClusters;
    const vmLists = await Promise.all(targets.map(fetchVmsFromCluster));

    return res.json(vmLists.flat());
  } catch (err) {
    return res.status(500).json({
      error: parseError(err),
    });
  }
});

// 🔹 Endpoint: detail VM by ID
app.get("/vm/:node/:vmid", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req, { required: true });
    if (error) {
      return res.status(400).json({ error });
    }

    const { node, vmid } = req.params;
    const response = await cluster.api.get(`/nodes/${node}/qemu/${vmid}/status/current`);

    return res.json({
      ...response.data.data,
      cluster: cluster.id,
    });
  } catch (err) {
    return res.status(500).json({
      error: parseError(err),
    });
  }
});

// 🔹 Endpoint: hapus VM dengan konfirmasi nama
app.post("/vm/delete", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req, { required: true });
    if (error) {
      return res.status(400).json({ error });
    }

    const node = String(req.body?.node || "").trim();
    const vmid = parseIntegerField(req.body?.vmid, "vmid", {
      min: 1,
      max: 999999999,
    });
    const confirmName = String(req.body?.confirmName || "").trim();

    if (!node) {
      throw new ValidationError("Parameter node wajib diisi");
    }

    if (!confirmName) {
      throw new ValidationError("Nama VM konfirmasi wajib diisi");
    }

    const configRes = await cluster.api.get(`/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}/config`);
    const actualName = String(configRes.data?.data?.name || `vm-${vmid}`).trim();

    if (confirmName !== actualName) {
      throw new ValidationError(`Nama VM tidak cocok. Ketik persis: ${actualName}`);
    }

    const deleteRes = await cluster.api.delete(`/nodes/${encodeURIComponent(node)}/qemu/${encodeURIComponent(vmid)}`);
    removeStoredVmCredential(cluster.id, node, vmid);

    return res.json({
      success: true,
      action: "delete",
      cluster: cluster.id,
      node,
      vmid,
      name: actualName,
      upid: deleteRes.data?.data,
    });
  } catch (err) {
    if (err instanceof ValidationError) {
      return res.status(400).json({
        error: err.message,
      });
    }

    return res.status(500).json({
      error: parseError(err),
    });
  }
});

// 🔹 Endpoint: info akses SSH VM
app.get("/vm/:node/:vmid/ssh-info", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req, { required: true });
    if (error) {
      return res.status(400).json({ error });
    }

    const node = String(req.params?.node || "").trim();
    const vmid = parseIntegerField(req.params?.vmid, "vmid", {
      min: 1,
      max: 999999999,
    });
    const requestedUser = String(req.query?.username || "").trim();

    const cached = getStoredVmCredential(cluster.id, node, vmid);
    const username = requestedUser || cached?.username || "root";
    if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(username)) {
      throw new ValidationError("Username SSH tidak valid");
    }

    const hostname = await fetchVmHostname(cluster, node, vmid, "");
    const password = cached?.password || generatePassword();
    const { ip, source } = await detectVmIpFromGuestAgent(cluster, node, vmid);

    if (!cached) {
      storeVmCredential({
        cluster: cluster.id,
        node,
        vmid,
        hostname,
        username,
        password,
      });
    }

    return res.json({
      cluster: cluster.id,
      node,
      vmid,
      ssh: {
        hostname,
        username,
        password,
        ip,
        port: DEFAULT_SSH_PORT,
        source,
        command: `ssh ${username}@${ip || hostname} -p ${DEFAULT_SSH_PORT}`,
        notes: [
          ip
            ? "IP didapat dari QEMU Guest Agent"
            : "IP belum tersedia. Pastikan VM sudah running, network aktif, dan QEMU Guest Agent terpasang di guest OS.",
        ],
      },
    });
  } catch (err) {
    if (err instanceof ValidationError) {
      return res.status(400).json({
        error: err.message,
      });
    }

    return res.status(500).json({
      error: parseError(err),
    });
  }
});

// 🔹 Endpoint: create VM baru (mode ISO)
app.post("/vm/create", async (req, res) => {
  try {
    const { cluster, error } = resolveCluster(req, { required: true });
    if (error) {
      return res.status(400).json({ error });
    }

    const node = String(req.body?.node || "").trim();
    const name = String(req.body?.name || "").trim();
    const storage = String(req.body?.storage || "").trim();
    const bridge = String(req.body?.bridge || "").trim();
    const iso = String(req.body?.iso || "").trim();
    const sshUser = String(req.body?.sshUser || "root").trim();

    if (!node) {
      throw new ValidationError("Parameter node wajib diisi");
    }

    if (!name) {
      throw new ValidationError("Nama VM wajib diisi");
    }

    if (name.length < 2 || name.length > 64) {
      throw new ValidationError("Nama VM harus di antara 2 sampai 64 karakter");
    }

    if (!storage) {
      throw new ValidationError("Storage target wajib dipilih");
    }

    if (!bridge) {
      throw new ValidationError("Bridge network wajib dipilih");
    }

    if (!/^[a-z_][a-z0-9_-]{0,31}$/i.test(sshUser)) {
      throw new ValidationError("Username SSH tidak valid");
    }

    const cores = parseIntegerField(req.body?.cores, "CPU cores", { min: 1, max: 64 });
    const memory = parseIntegerField(req.body?.memory, "Memory (MB)", { min: 256, max: 1048576 });
    const diskSizeGb = parseIntegerField(req.body?.diskSizeGb, "Disk size (GB)", { min: 1, max: 4096 });
    const onboot = parseBooleanField(req.body?.onboot, "onboot", false);

    const nodes = await fetchNodesFromCluster(cluster);
    const targetNode = nodes.find((item) => item.node === node);
    if (!targetNode) {
      throw new ValidationError(`Node ${node} tidak ditemukan di cluster ${cluster.id}`);
    }

    const resources = await loadNodeCreateResources(cluster, node);
    const storageExists = resources.storages.some((item) => item.storage === storage);
    if (!storageExists) {
      throw new ValidationError(`Storage ${storage} tidak tersedia untuk image VM di node ${node}`);
    }

    const bridgeExists = resources.bridges.some((item) => item.iface === bridge);
    if (!bridgeExists) {
      throw new ValidationError(`Bridge ${bridge} tidak tersedia di node ${node}`);
    }

    if (iso) {
      const isoExists = resources.isos.some((item) => item.volid === iso);
      if (!isoExists) {
        throw new ValidationError(`ISO ${iso} tidak ditemukan pada node ${node}`);
      }
    }

    const nextIdRes = await cluster.api.get("/cluster/nextid");
    const vmid = parseIntegerField(nextIdRes.data?.data, "VMID otomatis", {
      min: 100,
      max: 999999999,
    });

    const payload = {
      vmid,
      name,
      cores,
      memory,
      scsihw: "virtio-scsi-pci",
      scsi0: `${storage}:${diskSizeGb}`,
      net0: `virtio,bridge=${bridge}`,
      onboot: onboot ? 1 : 0,
    };

    if (iso) {
      payload.ide2 = `${iso},media=cdrom`;
      payload.boot = "order=scsi0;ide2;net0";
    }

    const formPayload = new URLSearchParams();
    Object.entries(payload).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== "") {
        formPayload.append(key, String(value));
      }
    });

    const createRes = await cluster.api.post(
      `/nodes/${encodeURIComponent(node)}/qemu`,
      formPayload.toString(),
      {
        headers: {
          "Content-Type": "application/x-www-form-urlencoded",
        },
      },
    );

    const hostname = normalizeVmHostname(name, vmid);
    const password = generatePassword();
    const setPasswordResult = await trySetGuestUserPassword(cluster, node, vmid, sshUser, password);
    const { ip, source } = await detectVmIpFromGuestAgent(cluster, node, vmid);

    storeVmCredential({
      cluster: cluster.id,
      node,
      vmid,
      hostname,
      username: sshUser,
      password,
    });

    const sshNotes = [];
    if (!setPasswordResult.applied) {
      sshNotes.push(
        `Password belum bisa diterapkan ke guest OS: ${flattenError(setPasswordResult.error)}. Biasanya karena OS belum terinstall/boot atau QEMU Guest Agent belum aktif.`,
      );
    }

    if (!ip) {
      sshNotes.push(
        "IP belum terdeteksi. Pastikan VM running, DHCP/static IP sudah benar, dan QEMU Guest Agent aktif di dalam VM.",
      );
    }

    return res.json({
      success: true,
      cluster: cluster.id,
      node,
      vmid,
      upid: createRes.data?.data,
      ssh: {
        hostname,
        username: sshUser,
        password,
        ip,
        port: DEFAULT_SSH_PORT,
        source,
        passwordApplied: setPasswordResult.applied,
        command: `ssh ${sshUser}@${ip || hostname} -p ${DEFAULT_SSH_PORT}`,
        notes: sshNotes,
      },
    });
  } catch (err) {
    if (err instanceof ValidationError) {
      return res.status(400).json({
        error: err.message,
      });
    }

    return res.status(500).json({
      error: parseError(err),
    });
  }
});

async function handleVmStatusAction(req, res, action) {
  try {
    const { cluster, error } = resolveCluster(req, { required: true });
    if (error) {
      return res.status(400).json({ error });
    }

    const node = req.body?.node || req.query?.node;
    const vmid = req.body?.vmid || req.query?.vmid;

    if (!node || !vmid) {
      return res.status(400).json({
        error: "Parameter node dan vmid wajib diisi",
      });
    }

    const response = await cluster.api.post(`/nodes/${node}/qemu/${vmid}/status/${action}`);

    return res.json({
      success: true,
      action,
      cluster: cluster.id,
      node,
      vmid,
      upid: response.data?.data,
    });
  } catch (err) {
    return res.status(500).json({
      error: parseError(err),
    });
  }
}

// 🔹 Endpoint: start VM
app.post("/status/start", async (req, res) => {
  await handleVmStatusAction(req, res, "start");
});

// 🔹 Endpoint: stop VM
app.post("/status/stop", async (req, res) => {
  await handleVmStatusAction(req, res, "stop");
});

// 🔹 Endpoint: reboot VM
app.post("/status/reboot", async (req, res) => {
  await handleVmStatusAction(req, res, "reboot");
});

// Start server
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Server jalan di http://localhost:${PORT}`);
});