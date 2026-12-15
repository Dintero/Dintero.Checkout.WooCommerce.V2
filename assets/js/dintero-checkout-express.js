jQuery( function ( $ ) {
    /* Check if WP has added our localized parameters (refer to class-dintero-checkout-assets.php.) */
    if ( ! dinteroCheckoutParams ) {
        return;
    }

    const gatewayParams = dinteroCheckoutParams;

    const dinteroCheckoutForWooCommerce = {
        bodyEl: $( "body" ),
        checkoutFormSelector: "form.checkout",
        preventPaymentMethodChange: false,
        selectAnotherSelector: "#dintero-checkout-select-other",
        paymentMethodEl: $( 'input[name="payment_method"]' ),
        checkout: null,
        validation: false,
        isLocked: false,
        updateTimer: null,
        alreadyRedirected: false,
        isFinalizing: false,
        pendingAddressCallback: null,
        lastShippingOption: null,

        /**
         * Updates the checkout based on a timer to not spam updates each time an event wants to, but rather limits to one update per second.
         */
        delayUpdateCheckout() {
            // Once the order is submitted for payment (onValidateSession), the session is being authorized/consumed by Dintero. Any session update now races the authorization, can hit a consumed session (404 NOT_FOUND), and break the onPayment redirect. Stop touching the session.
            if ( dinteroCheckoutForWooCommerce.isFinalizing ) {
                return;
            }

            if ( dinteroCheckoutForWooCommerce.updateTimer ) {
                clearTimeout( dinteroCheckoutForWooCommerce.updateTimer );
            }

            // During an address callback Dintero holds the lock. Skip locking and let the timer fire update_checkout directly, relying on updatedCheckout for the result.
            if ( ! dinteroCheckoutForWooCommerce.pendingAddressCallback ) {
                if (
                    dinteroCheckoutForWooCommerce.isLocked === false &&
                    dinteroCheckoutForWooCommerce.checkout !== null
                ) {
                    dinteroCheckoutForWooCommerce.isLocked = true;
                    dinteroCheckoutForWooCommerce.checkout.lockSession();
                } else {
                    dinteroCheckoutForWooCommerce.updateCheckout();
                }
            }

            dinteroCheckoutForWooCommerce.updateTimer = setTimeout( () => {
                $( document.body ).trigger( "update_checkout" );
                dinteroCheckoutForWooCommerce.updateTimer = null;
            }, 1000 );
        },

        init() {
            $( document ).ready( dinteroCheckoutForWooCommerce.documentReady );
            dinteroCheckoutForWooCommerce.bodyEl.on(
                "change",
                'input[name="payment_method"]',
                dinteroCheckoutForWooCommerce.maybeChangeToDinteroCheckout,
            );
            dinteroCheckoutForWooCommerce.bodyEl.on(
                "click",
                dinteroCheckoutForWooCommerce.selectAnotherSelector,
                dinteroCheckoutForWooCommerce.changeFromDinteroCheckout,
            );
            if ( $( "#dintero-checkout-iframe" ).length !== 0 ) {
                dinteroCheckoutForWooCommerce.renderIframe();
            } else {
                console.error( "Dintero Checkout: Could not find the container for the iframe." );
            }

            // WC won't reload the checkout page if Dintero becomes available after being unavailable while remaining on the same page. E.g., when changing shipping method that makes the cart amount non-zero. This seems to only happen when WooCommerce Subscriptions is used.
            $( "body" ).on( "updated_checkout", function () {
                if (
                    0 === $( "#dintero-checkout-iframe" ).length &&
                    dinteroCheckoutForWooCommerce.isSelectedGateway()
                ) {
                    window.location.reload();
                }
            } );

            /* These are _WC_ events we attach onto. */
            dinteroCheckoutForWooCommerce.bodyEl.on( "update_checkout", dinteroCheckoutForWooCommerce.updateCheckout );
            dinteroCheckoutForWooCommerce.bodyEl.on(
                "updated_checkout",
                dinteroCheckoutForWooCommerce.updatedCheckout,
            );
            dinteroCheckoutForWooCommerce.bodyEl.on(
                "updated_checkout",
                dinteroCheckoutForWooCommerce.maybeDisplayShippingPrice,
            );
        },

        updateCheckout() {
            if (
                dinteroCheckoutForWooCommerce.checkout !== null &&
                ! dinteroCheckoutForWooCommerce.validation &&
                ! dinteroCheckoutForWooCommerce.isFinalizing
            ) {
                $( dinteroCheckoutForWooCommerce.checkoutFormSelector ).append(
                    '<input type="hidden" name="dintero_locked" id="dintero_locked" value=1>',
                );
            }
        },

        updatedCheckout( event, data ) {
            if (
                dinteroCheckoutForWooCommerce.checkout !== null &&
                ! dinteroCheckoutForWooCommerce.validation &&
                ! dinteroCheckoutForWooCommerce.isFinalizing
            ) {
                $( dinteroCheckoutForWooCommerce.checkoutFormSelector + " [name=dintero_locked]" ).remove();
                dinteroCheckoutForWooCommerce.isLocked = false;

                if ( dinteroCheckoutForWooCommerce.pendingAddressCallback ) {
                    $( "#dintero_address_callback" ).remove();
                    $( "#dintero_address_data" ).remove();
                    const callback = dinteroCheckoutForWooCommerce.pendingAddressCallback;
                    dinteroCheckoutForWooCommerce.pendingAddressCallback = null;

                    if ( data && data.result === "success" ) {
                        callback( { success: true } );
                    } else {
                        // wc_print_notices() returns HTML, strip tags before passing to Dintero.
                        const message =
                            data && data.messages
                                ? data.messages.replace( /<\/?[^>]+(>|$)\s*/g, "" )
                                : dinteroCheckoutParams.i18n.update_order_review_error;
                        callback( { success: false, error: message } );
                    }
                } else {
                    dinteroCheckoutForWooCommerce.checkout.refreshSession();
                }
            }
        },

        /**
         * Render the iframe and register callback functionality.
         */
        renderIframe() {
            const container = $( "#dintero-checkout-iframe" )[ 0 ];

            dintero
                .embed( {
                    container,
                    sid: dinteroCheckoutParams.SID,
                    popOut: true == dinteroCheckoutParams.popOut ? true : false,
                    language: dinteroCheckoutParams.language,
                    debug: true == dinteroCheckoutParams.sdkDebug,
                    onSession( event, checkout ) {
                        // If the session expires, the order object will be missing.
                        if ( event.session === undefined || event.session.order === undefined ) {
                            // Refresh the session to display the error message from Dintero. The error itself should be handled by any of other event handlers.
                            checkout.refreshSession();
                            return;
                        }

                        // The session is only reported while the checkout is interactive, so getting here after the order was submitted means the payment was abandoned.
                        dinteroCheckoutForWooCommerce.resumeCheckout( "the payment was not completed" );

                        // The customer changed the shipping option in the iframe. Forward it to WooCommerce so the totals stay in sync, but only if it differs from what we last sent to avoid an update loop. Compare the identifying fields (id, line_id, operator_product_id) instead of serialized JSON, since the server-rendered field value is encoded differently.
                        const shippingOption = event.session.order.shipping_option;
                        if ( shippingOption && dinteroCheckoutParams.shipping_in_iframe ) {
                            const current =
                                dinteroCheckoutForWooCommerce.lastShippingOption ||
                                dinteroCheckoutForWooCommerce.parseShippingDataField();
                            if ( ! current ) {
                                // On load, adopt the current option as the baseline instead of forwarding it: a fresh load otherwise looks like a shipping change and churns a lock/refresh cycle that leaves the checkout busy when the wallet launches.
                                dinteroCheckoutForWooCommerce.lastShippingOption = shippingOption;
                            } else if (
                                current.id !== shippingOption.id ||
                                current.line_id !== shippingOption.line_id ||
                                current.operator_product_id !== shippingOption.operator_product_id
                            ) {
                                dinteroCheckoutForWooCommerce.shippingMethodChanged( shippingOption );
                            }
                        }
                    },
                    onAddressCallback( event, checkout, callback ) {
                        // If the event carries no address (e.g., the session expired), fail the callback immediately. Storing it would leave the iframe waiting forever, since with nothing to update no updated_checkout cycle will run to resolve it.
                        const order = ( event.session && event.session.order ) || {};
                        if ( ! order.billing_address && ! order.shipping_address ) {
                            callback( {
                                success: false,
                                error: dinteroCheckoutParams.i18n.update_order_review_error,
                            } );
                            return;
                        }

                        dinteroCheckoutForWooCommerce.pendingAddressCallback = callback;

                        $( "form.checkout" ).append(
                            '<input type="hidden" name="dintero_locked" id="dintero_locked" value="1">',
                        );
                        $( "form.checkout" ).append(
                            '<input type="hidden" name="dintero_address_callback" id="dintero_address_callback" value="1">',
                        );

                        // Forward the address Dintero sent in the event so the session update can echo it back. It carries the organization_number for business purchases, which WooCommerce does not store and Dintero reverts if not confirmed.
                        $( "#dintero_address_data" ).remove();
                        $( "form.checkout" ).append(
                            $( "<input>", {
                                type: "hidden",
                                name: "dintero_address_data",
                                id: "dintero_address_data",
                                value: JSON.stringify( {
                                    billing_address: order.billing_address,
                                    shipping_address: order.shipping_address,
                                } ),
                            } ),
                        );

                        dinteroCheckoutForWooCommerce.updateAddress(
                            order.billing_address,
                            order.shipping_address,
                        );
                    },
                    onPayment( event, checkout ) {
                        // Prevent multiple redirects.
                        if ( dinteroCheckoutForWooCommerce.alreadyRedirected ) {
                            return;
                        }
                        dinteroCheckoutForWooCommerce.alreadyRedirected = true;
                        window.location = event.href;
                    },
                    onPaymentError( event, checkout ) {
                        dinteroCheckoutForWooCommerce.logToFile(
                            dinteroCheckoutParams.SID +
                                " | Payment error" +
                                ( event.error ? ": " + event.error : "" ) +
                                ". Resetting the checkout.",
                        );
                        checkout.destroy();

                        $.ajax( {
                            type: "POST",
                            dataType: "json",
                            data: {
                                nonce: dinteroCheckoutParams.print_notice_nonce,
                                message: "A payment error was encountered.",
                                notice_type: "error",
                            },
                            url: dinteroCheckoutParams.print_notice_url,
                            complete() {
                                dinteroCheckoutForWooCommerce.unsetSession( event.href );
                            },
                        } );
                    },
                    onSessionCancel( event, checkout ) {
                        dinteroCheckoutForWooCommerce.logToFile(
                            dinteroCheckoutParams.SID + " | Session cancelled. Resetting the checkout.",
                        );
                        checkout.destroy();
                        dinteroCheckoutForWooCommerce.unsetSession( event.href );
                    },
                    onSessionNotFound( event, checkout ) {
                        /* The session may already be paid if the page was reloaded during payment (e.g. mobile Chrome discards the tab during the Klarna app switch). Try to recover the placed order before falling back to resetting the checkout. */
                        dinteroCheckoutForWooCommerce.logToFile(
                            dinteroCheckoutParams.SID + " | Session not found. Attempting order recovery.",
                        );
                        dinteroCheckoutForWooCommerce.recoverOrder( 0 );
                    },
                    onSessionLocked( event, checkout, callback ) {
                        if ( ! dinteroCheckoutForWooCommerce.pendingAddressCallback ) {
                            dinteroCheckoutForWooCommerce.delayUpdateCheckout();
                        }
                    },
                    onSessionLockFailed( event, checkout ) {
                        console.warn( "Failed to lock the checkout.", event );
                        dinteroCheckoutForWooCommerce.logToFile(
                            dinteroCheckoutParams.SID + " | Failed to lock the session.",
                        );
                    },
                    onActivePaymentType( event, checkout ) {
                        // Unused.
                    },
                    onValidateSession( event, checkout, callback ) {
                        dinteroCheckoutForWooCommerce.logToFile(
                            dinteroCheckoutParams.SID + " | Validating session with id: " + event.session.id,
                        );
                        $( "#dintero-checkout-wc-form" ).block( {
                            message: null,
                            overlayCSS: {
                                background: "#fff",
                                opacity: 0.6,
                            },
                        } );
                        // Freeze session updates while the order is submitted and the payment authorized. Unlike validation (reset synchronously below), this must stay set across the async submitOrder; onPayment clears it by redirecting, otherwise resumeCheckout does.
                        dinteroCheckoutForWooCommerce.isFinalizing = true;

                        // Cancel any queued update and drop the lock marker so an update_checkout scheduled just before finalizing cannot still PUT the session (dwc_can_update_checkout() requires dintero_locked).
                        // Matched by name, not id: updateCheckout() appends a marker per update, so several can coexist, and an id selector would only ever remove the first.
                        if ( dinteroCheckoutForWooCommerce.updateTimer ) {
                            clearTimeout( dinteroCheckoutForWooCommerce.updateTimer );
                            dinteroCheckoutForWooCommerce.updateTimer = null;
                        }
                        $( dinteroCheckoutForWooCommerce.checkoutFormSelector + " [name=dintero_locked]" ).remove();

                        dinteroCheckoutForWooCommerce.validation = true;
                        dinteroCheckoutForWooCommerce.updateAddress(
                            event.session.order.billing_address,
                            event.session.order.shipping_address,
                            true,
                        );
                        if ( 0 < $( "form.checkout #terms" ).length ) {
                            $( "form.checkout #terms" ).prop( "checked", true );
                        }

                        const id = checkout.session.id;
                        dinteroCheckoutForWooCommerce.submitOrder( callback, id );
                        dinteroCheckoutForWooCommerce.validation = false;
                    },
                } )
                .then( function ( checkout ) {
                    dinteroCheckoutForWooCommerce.checkout = checkout;
                } );
        },

        /**
         * Lifts the update freeze from onValidateSession, and releases the form blocked with it.
         *
         * @param {string} reason Why the freeze is lifted, for the log.
         */
        resumeCheckout( reason ) {
            if ( ! dinteroCheckoutForWooCommerce.isFinalizing ) {
                return;
            }

            dinteroCheckoutForWooCommerce.logToFile(
                dinteroCheckoutParams.SID + " | Resuming checkout updates: " + reason + ".",
            );
            dinteroCheckoutForWooCommerce.isFinalizing = false;
            $( "#dintero-checkout-wc-form" ).unblock();
            dinteroCheckoutForWooCommerce.unblockForm();
        },

        unsetSession( redirectUrl ) {
            $.ajax( {
                type: "POST",
                dataType: "json",
                data: {
                    nonce: dinteroCheckoutParams.unset_session_nonce,
                },
                url: dinteroCheckoutParams.unset_session_url,
                complete() {
                    window.location.replace( redirectUrl );
                },
            } );
        },

        /**
         * Check with the server whether the lost session was already paid, and if so redirect the customer to the confirmation page. Retries since the authorization may complete moments after the session disappears. Falls back to resetting the checkout page (the same page). The checkout will automatically be destroyed.
         *
         * @param {number} attempt The current attempt.
         */
        recoverOrder( attempt ) {
            const retryOrReset = () => {
                if ( attempt < 2 ) {
                    setTimeout( () => dinteroCheckoutForWooCommerce.recoverOrder( attempt + 1 ), 2000 );
                } else {
                    dinteroCheckoutForWooCommerce.unsetSession( window.location.pathname );
                }
            };

            $.ajax( {
                type: "POST",
                dataType: "json",
                data: {
                    nonce: dinteroCheckoutParams.recover_order_nonce,
                },
                url: dinteroCheckoutParams.recover_order_url,
                success( response ) {
                    if ( response.success && response.data && response.data.redirect ) {
                        window.location.replace( response.data.redirect );
                        return;
                    }

                    retryOrReset();
                },
                error: retryOrReset,
            } );
        },
        /**
         * Triggers on document ready.
         */
        documentReady() {
            if ( 0 < $( 'input[name="payment_method"]' ).length ) {
                dinteroCheckoutForWooCommerce.paymentMethod = $( 'input[name="payment_method"]' )
                    .filter( ":checked" )
                    .val();
            } else {
                dinteroCheckoutForWooCommerce.paymentMethod = "dintero_checkout";
            }

            if (
                ! dinteroCheckoutParams.payForOrder &&
                dinteroCheckoutForWooCommerce.paymentMethod === "dintero_checkout"
            ) {
                dinteroCheckoutForWooCommerce.moveExtraCheckoutFields();
            }

            dinteroCheckoutForWooCommerce.delayUpdateCheckout();
        },

        /**
         * When the customer changes from Dintero Checkout to other payment methods.
         *
         * @param {Event} e
         */
        changeFromDinteroCheckout( e ) {
            e.preventDefault();
            $( dinteroCheckoutForWooCommerce.checkoutFormSelector ).block( {
                message: null,
                overlayCSS: {
                    background: "#fff",
                    opacity: 0.6,
                },
            } );

            $.ajax( {
                type: "POST",
                dataType: "json",
                data: {
                    dintero_checkout: false,
                    nonce: dinteroCheckoutParams.change_payment_method_nonce,
                },
                url: dinteroCheckoutParams.change_payment_method_url,
                complete( data ) {
                    window.location.href = data.responseJSON.data.redirect;
                },
            } );
        },
        /**
         * When the customer changes to Dintero Checkout from other payment methods.
         */
        maybeChangeToDinteroCheckout() {
            if ( ! dinteroCheckoutForWooCommerce.preventPaymentMethodChange ) {
                if ( "dintero_checkout" === $( this ).val() ) {
                    $( ".woocommerce-info" ).remove();
                    $( dinteroCheckoutForWooCommerce.checkoutFormSelector ).block( {
                        message: null,
                        overlayCSS: {
                            background: "#fff",
                            opacity: 0.6,
                        },
                    } );
                    $.ajax( {
                        type: "POST",
                        data: {
                            dintero_checkout: true,
                            nonce: dinteroCheckoutParams.change_payment_method_nonce,
                        },
                        dataType: "json",
                        url: dinteroCheckoutParams.change_payment_method_url,
                        complete( data ) {
                            window.location.href = data.responseJSON.data.redirect;
                        },
                    } );
                }
            }
        },
        /*
         * Check if Dintero Checkout is the selected gateway.
         */
        isSelectedGateway() {
            return $( 'input[name="payment_method"]' ).filter( ":checked" ).val() === "dintero_checkout";
        },
        /**
         * Moves all non standard fields to the extra checkout fields.
         */
        moveExtraCheckoutFields() {
            // Move order comments.
            $( ".woocommerce-additional-fields" ).appendTo( "#dintero-express-extra-checkout-fields" );

            const form = $( 'form[name="checkout"] input, form[name="checkout"] select, textarea' );
            for ( let i = 0; i < form.length; i++ ) {
                const name = form[ i ].name;
                // Check if field is inside the order review.
                if ( $( "table.woocommerce-checkout-review-order-table" ).find( form[ i ] ).length ) {
                    continue;
                }

                // Check if this is a standard field.
                if ( -1 === $.inArray( name, dinteroCheckoutParams.standardWooCheckoutFields ) ) {
                    // This is not a standard Woo field, move to our div.
                    if ( 0 < $( "p#" + name + "_field" ).length ) {
                        $( "p#" + name + "_field" ).appendTo( "#dintero-express-extra-checkout-fields" );
                    } else {
                        $( 'input[name="' + name + '"]' )
                            .closest( "p" )
                            .appendTo( "#dintero-express-extra-checkout-fields" );
                    }
                }
            }
        },

        /* Maybe update the shipping and billing address. */
        updateAddress( billingAddress, shippingAddress, finalize = false ) {
            if (
                "express_popout" !== dinteroCheckoutParams.checkout_flow &&
                "express_embedded" !== dinteroCheckoutParams.checkout_flow
            ) {
                return;
            }

            let did_update = false;

            billingAddress = billingAddress || shippingAddress;
            if ( billingAddress ) {
                // Maybe set names if its a b2b purchase.
                if ( billingAddress.co_address ) {
                    billingAddress.first_name =
                        billingAddress.first_name ||
                        billingAddress.co_address.split( " " )[ 0 ] ||
                        billingAddress.business_name;
                    billingAddress.last_name =
                        billingAddress.last_name ||
                        billingAddress.co_address.split( " " )[ 1 ] ||
                        billingAddress.business_name;
                }

                if ( "first_name" in billingAddress ) {
                    // first_name=shipping_address.first_name || shipping_address.co_address.split(" ")[0] || shipping_address.business_name
                    $( "#billing_first_name" ).val( billingAddress.first_name );
                }

                if ( "last_name" in billingAddress ) {
                    // first_name=shipping_address.first_name || shipping_address.co_address.split(" ")[0] || shipping_address.business_name
                    $( "#billing_last_name" ).val( billingAddress.last_name );
                }

                if ( "business_name" in billingAddress ) {
                    $( "#billing_company" ).val( billingAddress.business_name );
                }

                if ( "address_line" in billingAddress ) {
                    $( "#billing_address_1" ).val( billingAddress.address_line );
                }

                if ( "postal_code" in billingAddress ) {
                    $( "#billing_postcode" ).val( billingAddress.postal_code );
                }

                if ( "postal_place" in billingAddress ) {
                    $( "#billing_city" ).val( billingAddress.postal_place );
                }

                if ( "country" in billingAddress ) {
                    $( "#billing_country" ).val( billingAddress.country );
                }

                if ( "email" in billingAddress ) {
                    $( "#billing_email" ).val( billingAddress.email );
                }

                if ( "phone_number" in billingAddress ) {
                    $( "#billing_phone" ).val( billingAddress.phone_number );
                }

                // 'billing' => Default to customer billing address
                // 'shipping' => Default to customer shipping address
                // 'billing_only' => Force shipping to the customer billing address only.
                if (
                    "billing_only" !== dinteroCheckoutParams.woocommerceShipToDestination &&
                    ! dinteroCheckoutParams.allowDifferentBillingShippingAddress
                ) {
                    dinteroCheckoutForWooCommerce.saveAddressToShippingFields( billingAddress );
                }

                /**
                 * Dintero does not require first and last name for business purchases, whereas this is required by WooCommerce.
                 * For this purpose, we have to add 'N/A' to these fields. These default values will be overwritten the
                 * next time Dintero sends us first and last name.
                 */
                if ( finalize ) {
                    if ( ! $( "#billing_first_name" ).val().trim() ) {
                        $( "#billing_first_name" ).val( "N/A" );
                    }

                    if ( ! $( "#billing_last_name" ).val().trim() ) {
                        $( "#billing_last_name" ).val( "⠀" );
                    }
                }

                did_update = true;
            }

            if (
                dinteroCheckoutParams.allowDifferentBillingShippingAddress &&
                shippingAddress &&
                Object.keys( shippingAddress ).length > 1
            ) {
                dinteroCheckoutForWooCommerce.saveAddressToShippingFields( shippingAddress, billingAddress );

                /**
                 * Dintero does not require first and last name for business purchases, whereas this is required by WooCommerce.
                 * For this purpose, we have to add 'N/A' to these fields. These default values will be overwritten the
                 * next time Dintero sends us first and last name.
                 */

                /* The billing address should never be unset, but the shipping address may be unset: */
                if ( finalize ) {
                    const shippingFirstName = $( "#shipping_first_name" );
                    if ( shippingFirstName.length > 0 && ! shippingFirstName.val().trim() ) {
                        shippingFirstName.val( "N/A" );
                    }

                    const shippingLastName = $( "#shipping_last_name" );
                    if ( shippingLastName.length > 0 && ! shippingLastName.val().trim() ) {
                        shippingLastName.val( "⠀" );
                    }
                }

                did_update = true;
            }

            // Trigger changes
            if ( did_update && dinteroCheckoutForWooCommerce.validation !== true ) {
                //$( "#billing_email" ).change()
                //$( "#billing_email" ).blur()
                dinteroCheckoutForWooCommerce.delayUpdateCheckout();
            }
        },

        /**
         * Saves the address to the shipping fields.
         *
         * @param {Object} address - The address object containing address details.
         * @param {Object} default - The default address object containing default address details.
         */
        saveAddressToShippingFields( address, defaults = {} ) {
            $( "#ship-to-different-address-checkbox" ).prop( "checked", true );

            if ( address.co_address ) {
                address.first_name =
                    address.first_name || address.co_address.split( " " )[ 0 ] || address.business_name;
                address.last_name = address.last_name || address.co_address.split( " " )[ 1 ] || address.business_name;
            }

            if ( "first_name" in address ) {
                $( "#shipping_first_name" ).val( address.first_name );
            }

            if ( "last_name" in address ) {
                $( "#shipping_last_name" ).val( address.last_name );
            }

            if ( "business_name" in address ) {
                if ( 0 === $( "#billing_company" ).length ) {
                    $( "#billing_company" ).val( address.business_name );
                }

                $( "#shipping_company" ).val( address.business_name );
            }

            if ( "address_line" in address ) {
                $( "#shipping_address_1" ).val( address.address_line );
            }

            if ( "postal_code" in address ) {
                $( "#shipping_postcode" ).val( address.postal_code );
            }

            if ( "postal_place" in address ) {
                $( "#shipping_city" ).val( address.postal_place );
            }

            if ( "country" in address ) {
                $( "#shipping_country" ).val( address.country );
                //$( "#shipping_country" ).change()
            }

            const shippingPhone = $( "#shipping_phone" );
            if ( shippingPhone.length ) {
                shippingPhone.val( ( address.phone_number || defaults.phone_number ) ?? "" );
            }

            const shippingEmail = $( "#shipping_email" );
            if ( shippingEmail.length ) {
                shippingEmail.val( ( address.email || defaults.email ) ?? "" );
            }
        },

        shippingMethodChanged( shipping ) {
            // Remember what was forwarded in a property, not just the DOM field — the field may be removed by checkout field filters, and the loop guard in onSession must always terminate.
            dinteroCheckoutForWooCommerce.lastShippingOption = shipping;
            $( "#dintero_shipping_data" ).val( JSON.stringify( shipping ) );
            $( "body" ).trigger( "dintero_shipping_option_changed", [ shipping ] );
            dinteroCheckoutForWooCommerce.delayUpdateCheckout();
        },

        /**
         * Parse the server-rendered value of the shipping data field, if any.
         *
         * @return {Object|null} The shipping option the field holds, or null.
         */
        parseShippingDataField() {
            try {
                return JSON.parse( $( "#dintero_shipping_data" ).val() ) || null;
            } catch ( e ) {
                return null;
            }
        },

        /**
         * Display Shipping Price in order review if Display shipping methods in iframe settings is active.
         */
        maybeDisplayShippingPrice() {
            // Check if we already have set the price. If we have, return.
            if ( $( ".dintero-shipping" ).length ) {
                return;
            }
            if (
                "dintero_checkout" === dinteroCheckoutForWooCommerce.paymentMethod &&
                dinteroCheckoutParams.shipping_in_iframe
            ) {
                if ( $( "#shipping_method input[type='radio']" ).length ) {
                    // Multiple shipping options available.
                    $( "#shipping_method input[type='radio']:checked" ).each( function () {
                        const idVal = $( this ).attr( "id" );
                        const shippingPrice = $( "label[for='" + idVal + "']" ).text();
                        $( ".woocommerce-shipping-totals td" ).html( shippingPrice );
                        $( ".woocommerce-shipping-totals td" ).addClass( "dintero-shipping" );
                    } );
                } else {
                    // Only one shipping option available.
                    const idVal = $( "#shipping_method input[name='shipping_method[0]']" ).attr( "id" );
                    const shippingPrice = $( "label[for='" + idVal + "']" ).text();
                    $( ".woocommerce-shipping-totals td" ).html( shippingPrice );
                    $( ".woocommerce-shipping-totals td" ).addClass( "dintero-shipping" );
                }
            }
        },

        /**
         * Block form fields from being modified by the user.
         */
        blockForm() {
            /* Order review. */
            $( ".woocommerce-checkout-review-order-table" ).block( {
                message: dinteroCheckoutParams.pip_text,
                overlayCSS: {
                    background: "#fff",
                },
                css: {
                    width: "fit-content",
                    height: "fit-content",
                    padding: "0.2em 0.8em",
                    border: "none",
                },
                blockMsgClass: "dintero-checkout-pip",
            } );

            /* Additional checkout fields. */
            $( "#dintero-express-extra-checkout-fields" ).block( {
                message: null,
                overlayCSS: {
                    background: "#fff",
                },
                blockMsgClass: "dintero-checkout-pip",
            } );

            $( ".dintero-checkout-pip" ).siblings( ".blockOverlay" ).addClass( "dintero-checkout-no-spinner" );
        },

        /**
         * Unblock form fields.
         */
        unblockForm() {
            /* Order review. */
            $( ".woocommerce-checkout-review-order-table" ).unblock();

            /* Additional checkout fields. */
            $( "#dintero-express-extra-checkout-fields" ).unblock();
        },

        /**
         * Submit the order using the WooCommerce AJAX function.
         *
         * @param {callback} callback
         * @param {id} id The session id.
         */
        submitOrder( callback, id ) {
            this.blockForm();

            $.ajax( {
                type: "POST",
                url: dinteroCheckoutParams.verifyOrderTotalURL,
                data: {
                    id,
                    nonce: dinteroCheckoutParams.verifyOrderTotalNonce,
                },
                dataType: "json",
                success: ( data ) => {
                    if ( ! data.success ) {
                        dinteroCheckoutForWooCommerce.failOrder(
                            "submit order failed",
                            dinteroCheckoutParams.verifyOrderTotalError,
                            callback,
                        );
                        return;
                    }

                    $.ajax( {
                        type: "POST",
                        url: dinteroCheckoutParams.submitOrder,
                        data: $( "form.checkout" ).serialize(),
                        dataType: "json",
                        success( data ) {
                            try {
                                if ( "success" === data.result ) {
                                    dinteroCheckoutForWooCommerce.logToFile(
                                        `${ dinteroCheckoutParams.SID } | Order ID ${ data.order_id } | Order submitted successfully.`,
                                    );
                                    callback( { success: true } );
                                } else {
                                    throw "Result failed";
                                }
                            } catch ( err ) {
                                console.error( err );

                                // The session was reset, so the page needs a new Dintero session.
                                if ( data.reload ) {
                                    dinteroCheckoutForWooCommerce.failOrder( "submission", "Checkout reload", callback );
                                    window.location.reload();
                                    return;
                                }

                                if ( data.messages ) {
                                    // Strip HTML code from messages.
                                    const messages = data.messages.replace( /<\/?[^>]+(>|$)\s+/g, "" );
                                    dinteroCheckoutForWooCommerce.printNotice( messages );
                                    dinteroCheckoutForWooCommerce.logToFile(
                                        dinteroCheckoutParams.SID + " | Checkout error | " + messages,
                                    );
                                    dinteroCheckoutForWooCommerce.failOrder( "submission", messages, callback );

                                    // The session no longer matches the posted checkout (e.g., autofill skipped update_checkout). Send the posted address and shipping to Dintero.
                                    if ( data.refresh ) {
                                        dinteroCheckoutForWooCommerce.delayUpdateCheckout();
                                        return;
                                    }
                                } else {
                                    dinteroCheckoutForWooCommerce.logToFile(
                                        dinteroCheckoutParams.SID + " | Checkout error | No message",
                                    );
                                    dinteroCheckoutForWooCommerce.failOrder( "submission", "Checkout error", callback );
                                }

                                $( "#shipping_first_name" ).val( ( i, value ) => {
                                    return value === "N/A" ? "" : "N/A";
                                } );

                                $( "#shipping_last_name" ).val( ( i, value ) => {
                                    return value === "⠀" ? "" : "⠀";
                                } );
                            }
                        },
                        error( data ) {
                            try {
                                dinteroCheckoutForWooCommerce.logToFile(
                                    dinteroCheckoutParams.SID + " | AJAX error | " + JSON.stringify( data ),
                                );
                            } catch ( e ) {
                                dinteroCheckoutForWooCommerce.logToFile(
                                    dinteroCheckoutParams.SID + " | AJAX error | Failed to parse error message.",
                                );
                            }
                            dinteroCheckoutForWooCommerce.failOrder( "ajax-error", "Internal Server Error", callback );
                        },
                    } );
                },
                error: ( xhr, textStatus ) => {
                    dinteroCheckoutForWooCommerce.logToFile(
                        `${ dinteroCheckoutParams.SID } | Order total verification request failed | ${ textStatus } (HTTP ${ xhr.status }).`,
                    );
                    dinteroCheckoutForWooCommerce.failOrder(
                        "submit order failed",
                        dinteroCheckoutParams.verifyOrderTotalError,
                        callback,
                    );
                },
            } );
        },

        failOrder( event, errorMessage, callback ) {
            // The payment attempt failed and the customer stays on the checkout to retry, so lift the freeze to resume session updates (including the refreshSession below).
            dinteroCheckoutForWooCommerce.resumeCheckout( "the order could not be submitted" );

            callback( { success: false, clientValidationError: errorMessage } );

            // Renable the form.
            $( "body" ).trigger( "updated_checkout" );
            $( dinteroCheckoutForWooCommerce.checkoutFormSelector ).removeClass( "processing" );
            $( dinteroCheckoutForWooCommerce.checkoutFormSelector ).unblock();
            this.unblockForm();
        },

        printNotice( message, noticeType = "error" ) {
            /* There are two wrappers for some reason hence the first() to prevent duplicate notices. */
            $( ".woocommerce-notices-wrapper" )
                .first()
                .append( `<div class='woocommerce-${ noticeType }' role='alert'>${ message }</div>` );
            if ( "error" === noticeType ) {
                $( document.body ).trigger( "checkout_error", [ message ] );
            }
            $( "html, body" ).animate(
                {
                    scrollTop: $( ".woocommerce-notices-wrapper" ).offset().top - 100,
                },
                1000,
            );
        },

        /**
         * Logs the message to the Dintero Checkout log in WooCommerce.
         *
         * @param {string} message
         */
        logToFile( message ) {
            $.ajax( {
                url: dinteroCheckoutParams.log_to_file_url,
                type: "POST",
                dataType: "json",
                data: {
                    message,
                    nonce: dinteroCheckoutParams.log_to_file_nonce,
                },
            } );
        },
    };

    dinteroCheckoutForWooCommerce.init();
} );
