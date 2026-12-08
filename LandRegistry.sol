// SPDX-License-Identifier: MIT
pragma solidity ^0.8.20;

import {AccessControl} from "@openzeppelin/contracts/access/AccessControl.sol";

/**
 * @title LandRegistry
 * @notice Academic proof-of-concept for blockchain-based land registration and
 *         three-step ownership transfer (owner request -> buyer acceptance ->
 *         registrar approval).
 * @dev Personal data and documents are NOT stored on-chain. Only the owner's
 *      wallet address and a hash of the supporting document are recorded.
 */
contract LandRegistry is AccessControl {
    bytes32 public constant REGISTRAR_ROLE = keccak256("REGISTRAR_ROLE");

    // ---------------------------------------------------------------------
    // Types
    // ---------------------------------------------------------------------
    enum PropertyStatus {
        None, // not registered
        Registered, // registered, no transfer in progress
        TransferPending // locked: a transfer request is open
    }

    enum TransferState {
        None,
        Requested, // owner has requested, waiting for buyer
        Accepted // buyer accepted, waiting for registrar
    }

    struct Property {
        address owner;
        bytes32 docHash;
        PropertyStatus status;
    }

    struct TransferRequest {
        address buyer;
        TransferState state;
    }

    struct OwnershipRecord {
        address owner;
        uint256 timestamp;
    }

    // ---------------------------------------------------------------------
    // Storage
    // ---------------------------------------------------------------------
    mapping(uint256 => Property) private properties;
    mapping(uint256 => TransferRequest) private transfers;
    mapping(uint256 => OwnershipRecord[]) private history; // append-only

    // ---------------------------------------------------------------------
    // Events
    // ---------------------------------------------------------------------
    event PropertyRegistered(uint256 indexed landId, address indexed owner, bytes32 docHash);
    event TransferRequested(uint256 indexed landId, address indexed from, address indexed to);
    event TransferAccepted(uint256 indexed landId, address indexed buyer);
    event TransferApproved(uint256 indexed landId, address indexed registrar);
    event OwnershipTransferred(uint256 indexed landId, address indexed from, address indexed to);
    event TransferClosed(uint256 indexed landId, address indexed by, string reason);

    // ---------------------------------------------------------------------
    // Modifiers
    // ---------------------------------------------------------------------
    modifier propertyExists(uint256 landId) {
        require(properties[landId].status != PropertyStatus.None, "Property not found");
        _;
    }

    // ---------------------------------------------------------------------
    // Setup
    // ---------------------------------------------------------------------
    /**
     * @param registrar Wallet that receives the Registrar role. The deployer
     *        keeps the admin role (can grant or revoke registrars).
     */
    constructor(address registrar) {
        require(registrar != address(0), "Invalid registrar");
        _grantRole(DEFAULT_ADMIN_ROLE, msg.sender);
        _grantRole(REGISTRAR_ROLE, registrar);
    }

    // ---------------------------------------------------------------------
    // Registration (UC-02)
    // ---------------------------------------------------------------------
    function registerProperty(
        uint256 landId,
        address owner,
        bytes32 docHash
    ) external onlyRole(REGISTRAR_ROLE) {
        require(owner != address(0), "Invalid owner");
        require(properties[landId].status == PropertyStatus.None, "Land ID already registered");

        properties[landId] = Property(owner, docHash, PropertyStatus.Registered);
        history[landId].push(OwnershipRecord(owner, block.timestamp));

        emit PropertyRegistered(landId, owner, docHash);
    }

    // ---------------------------------------------------------------------
    // Transfer workflow (UC-05, UC-06, UC-07, UC-08)
    // ---------------------------------------------------------------------

    /// Step 1: the current owner requests a transfer. Locks the property.
    function requestTransfer(uint256 landId, address buyer) external propertyExists(landId) {
        Property storage p = properties[landId];
        require(msg.sender == p.owner, "Only owner can request");
        require(p.status == PropertyStatus.Registered, "Transfer already pending");
        require(buyer != address(0) && buyer != p.owner, "Invalid buyer");

        transfers[landId] = TransferRequest(buyer, TransferState.Requested);
        p.status = PropertyStatus.TransferPending;

        emit TransferRequested(landId, p.owner, buyer);
    }

    /// Step 2: the named buyer accepts the request.
    function acceptTransfer(uint256 landId) external propertyExists(landId) {
        TransferRequest storage t = transfers[landId];
        require(properties[landId].status == PropertyStatus.TransferPending, "No pending transfer");
        require(msg.sender == t.buyer, "Only named buyer can accept");
        require(t.state == TransferState.Requested, "Already accepted");

        t.state = TransferState.Accepted;

        emit TransferAccepted(landId, msg.sender);
    }

    /// Step 3: the registrar approves; ownership changes and history grows.
    function approveTransfer(uint256 landId) external onlyRole(REGISTRAR_ROLE) propertyExists(landId) {
        Property storage p = properties[landId];
        TransferRequest storage t = transfers[landId];
        require(p.status == PropertyStatus.TransferPending, "No pending transfer");
        require(t.state == TransferState.Accepted, "Buyer has not accepted");

        address from = p.owner;
        address to = t.buyer;

        p.owner = to;
        p.status = PropertyStatus.Registered;
        history[landId].push(OwnershipRecord(to, block.timestamp));
        delete transfers[landId];

        emit TransferApproved(landId, msg.sender);
        emit OwnershipTransferred(landId, from, to);
    }

    /// Registrar rejects a pending request (any stage). History is unchanged.
    function rejectTransfer(uint256 landId) external onlyRole(REGISTRAR_ROLE) propertyExists(landId) {
        _closeTransfer(landId, "rejected");
    }

    /// Buyer declines a request addressed to them.
    function declineTransfer(uint256 landId) external propertyExists(landId) {
        require(msg.sender == transfers[landId].buyer, "Only named buyer can decline");
        _closeTransfer(landId, "declined");
    }

    /// Owner cancels their own pending request.
    function cancelTransfer(uint256 landId) external propertyExists(landId) {
        require(msg.sender == properties[landId].owner, "Only owner can cancel");
        _closeTransfer(landId, "cancelled");
    }

    function _closeTransfer(uint256 landId, string memory reason) internal {
        require(properties[landId].status == PropertyStatus.TransferPending, "No pending transfer");
        properties[landId].status = PropertyStatus.Registered;
        delete transfers[landId];
        emit TransferClosed(landId, msg.sender, reason);
    }

    // ---------------------------------------------------------------------
    // Read functions (UC-03, UC-09, UC-11)
    // ---------------------------------------------------------------------
    function getProperty(uint256 landId)
        external
        view
        propertyExists(landId)
        returns (address owner, bytes32 docHash, PropertyStatus status)
    {
        Property storage p = properties[landId];
        return (p.owner, p.docHash, p.status);
    }

    function getTransfer(uint256 landId)
        external
        view
        propertyExists(landId)
        returns (address buyer, TransferState state)
    {
        TransferRequest storage t = transfers[landId];
        return (t.buyer, t.state);
    }

    function getOwnershipHistory(uint256 landId)
        external
        view
        propertyExists(landId)
        returns (OwnershipRecord[] memory)
    {
        return history[landId];
    }

    function verifyDocumentHash(uint256 landId, bytes32 hash)
        external
        view
        propertyExists(landId)
        returns (bool)
    {
        return properties[landId].docHash == hash;
    }
}
