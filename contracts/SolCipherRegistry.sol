// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

contract SolCipherRegistry {
    struct Document {
        address owner;
        string cid;
        bytes32 plaintextHash;
        bytes encryptedMetadata;
        uint64 createdAt;
        bool exists;
    }

    struct AccessGrant {
        bool active;
        uint64 expiresAt;
        bytes wrappedKey;
    }

    struct CreateDocumentInput {
        bytes32 docId;
        string cid;
        bytes32 plaintextHash;
        bytes encryptedMetadata;
        bytes ownerWrappedKey;
        address recipient;
        uint64 expiresAt;
        bytes recipientWrappedKey;
    }

    mapping(address => bytes) public encryptionKeys;
    mapping(bytes32 => Document) private documents;
    mapping(bytes32 => mapping(address => AccessGrant)) private grants;

    mapping(address => bytes32[]) private ownedDocs;
    mapping(address => bytes32[]) private sharedDocs;
    mapping(bytes32 => mapping(address => bool)) private sharedIndexed;

    event EncryptionKeyRegistered(address indexed user, bytes spkiPublicKey);
    event DocumentCreated(
        bytes32 indexed docId,
        address indexed owner,
        string cid,
        bytes32 plaintextHash
    );
    event AccessGranted(
        bytes32 indexed docId,
        address indexed owner,
        address indexed recipient,
        uint64 expiresAt
    );
    event AccessRevoked(
        bytes32 indexed docId,
        address indexed owner,
        address indexed recipient
    );

    error DocumentAlreadyExists();
    error DocumentNotFound();
    error NotDocumentOwner();
    error InvalidKey();
    error InvalidRecipient();

    function registerEncryptionKey(bytes calldata spkiPublicKey) external {
        if (spkiPublicKey.length < 32) revert InvalidKey();
        encryptionKeys[msg.sender] = spkiPublicKey;
        emit EncryptionKeyRegistered(msg.sender, spkiPublicKey);
    }

    function createAndShareDocument(CreateDocumentInput calldata input) external {
        if (documents[input.docId].exists) revert DocumentAlreadyExists();

        documents[input.docId] = Document({
            owner: msg.sender,
            cid: input.cid,
            plaintextHash: input.plaintextHash,
            encryptedMetadata: input.encryptedMetadata,
            createdAt: uint64(block.timestamp),
            exists: true
        });

        grants[input.docId][msg.sender] = AccessGrant({
            active: true,
            expiresAt: 0,
            wrappedKey: input.ownerWrappedKey
        });
        ownedDocs[msg.sender].push(input.docId);

        emit DocumentCreated(input.docId, msg.sender, input.cid, input.plaintextHash);

        if (input.recipient != address(0) && input.recipient != msg.sender) {
            _grantAccess(
                input.docId,
                msg.sender,
                input.recipient,
                input.expiresAt,
                input.recipientWrappedKey
            );
        }
    }

    function grantAccess(
        bytes32 docId,
        address recipient,
        uint64 expiresAt,
        bytes calldata recipientWrappedKey
    ) external {
        Document storage doc = documents[docId];
        if (!doc.exists) revert DocumentNotFound();
        if (doc.owner != msg.sender) revert NotDocumentOwner();
        if (recipient == address(0)) revert InvalidRecipient();

        _grantAccess(docId, msg.sender, recipient, expiresAt, recipientWrappedKey);
    }

    function revokeAccess(bytes32 docId, address recipient) external {
        Document storage doc = documents[docId];
        if (!doc.exists) revert DocumentNotFound();
        if (doc.owner != msg.sender) revert NotDocumentOwner();

        AccessGrant storage g = grants[docId][recipient];
        g.active = false;
        delete g.wrappedKey;

        emit AccessRevoked(docId, msg.sender, recipient);
    }

    function hasValidAccess(bytes32 docId, address user) public view returns (bool) {
        if (!documents[docId].exists) return false;
        AccessGrant storage g = grants[docId][user];
        if (!g.active) return false;
        if (g.expiresAt != 0 && block.timestamp > g.expiresAt) return false;
        return true;
    }

    function getDocumentForUser(
        bytes32 docId,
        address user
    )
        external
        view
        returns (
            address owner,
            string memory cid,
            bytes32 plaintextHash,
            bytes memory encryptedMetadata,
            uint64 createdAt,
            bool active,
            uint64 expiresAt,
            bytes memory wrappedKey
        )
    {
        Document storage doc = documents[docId];
        if (!doc.exists) revert DocumentNotFound();
        AccessGrant storage g = grants[docId][user];

        bool valid = g.active && (g.expiresAt == 0 || block.timestamp <= g.expiresAt);
        return (
            doc.owner,
            doc.cid,
            doc.plaintextHash,
            doc.encryptedMetadata,
            doc.createdAt,
            valid,
            g.expiresAt,
            valid ? g.wrappedKey : bytes("")
        );
    }

    function getOwnedDocuments(address owner) external view returns (bytes32[] memory) {
        return ownedDocs[owner];
    }

    function getSharedDocuments(address recipient) external view returns (bytes32[] memory) {
        return sharedDocs[recipient];
    }

    function _grantAccess(
        bytes32 docId,
        address owner,
        address recipient,
        uint64 expiresAt,
        bytes calldata wrappedKey
    ) internal {
        grants[docId][recipient] = AccessGrant({
            active: true,
            expiresAt: expiresAt,
            wrappedKey: wrappedKey
        });

        if (!sharedIndexed[docId][recipient]) {
            sharedIndexed[docId][recipient] = true;
            sharedDocs[recipient].push(docId);
        }

        emit AccessGranted(docId, owner, recipient, expiresAt);
    }
}